// Rear camera plus QR decoding: native BarcodeDetector when present, otherwise jsQR loaded on demand.

type Detect = (video: HTMLVideoElement) => Promise<string | null>;

interface NativeDetector {
  detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]>;
}
interface NativeDetectorClass {
  new (opts: { formats: string[] }): NativeDetector;
  getSupportedFormats?: () => Promise<string[]>;
}

export type CameraProblem = 'unsupported' | 'denied' | 'none' | 'busy' | 'decoder' | 'other';

export class CameraError extends Error {
  constructor(public kind: CameraProblem) {
    super(kind);
  }
}

const JSQR_SIZE = 480; // decode frames downscaled to this square
const JSQR_EVERY = 150; // ms between jsQR attempts
const NATIVE_EVERY = 100;

const nativeClass = () => (window as unknown as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;

/** True when the browser can decode QR natively (no extra download). */
export async function hasNativeQr(): Promise<boolean> {
  const BD = nativeClass();
  if (!BD) return false;
  try {
    const formats = BD.getSupportedFormats ? await BD.getSupportedFormats() : ['qr_code'];
    return formats.includes('qr_code');
  } catch {
    return false;
  }
}

function nativeDetect(): Detect {
  const det = new (nativeClass() as NativeDetectorClass)({ formats: ['qr_code'] });
  return async (v) => (await det.detect(v))[0]?.rawValue ?? null;
}

let jsqrLoad: Promise<Detect> | null = null;

/** Load the fallback decoder (a separate chunk). Safe to call early to warm it up. */
export function loadJsqr(): Promise<Detect> {
  jsqrLoad ??= import('jsqr')
    .then((m) => {
      // CommonJS interop: the function may sit one level deeper depending on the bundler mode.
      const mod = m as unknown as { default: unknown };
      const jsQR = (typeof mod.default === 'function' ? mod.default : (mod.default as { default: unknown }).default) as typeof m.default;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
      const detect: Detect = async (v) => {
        const vw = v.videoWidth;
        const vh = v.videoHeight;
        if (!vw || !vh) return null;
        // Centre square of the frame (where the viewfinder is), scaled down.
        const side = Math.min(vw, vh);
        const out = Math.min(JSQR_SIZE, side);
        if (canvas.width !== out) canvas.width = canvas.height = out;
        ctx.drawImage(v, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, out, out);
        const img = ctx.getImageData(0, 0, out, out);
        return jsQR(img.data, out, out, { inversionAttempts: 'dontInvert' })?.data || null;
      };
      return detect;
    })
    .catch((e) => {
      jsqrLoad = null; // allow a retry on a better connection
      throw e;
    });
  return jsqrLoad;
}

function problemOf(e: unknown): CameraProblem {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'none';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'other';
}

export class Camera {
  /** Decoding is skipped while paused; the preview keeps running. */
  paused = false;
  onCode: (text: string) => void = () => {};
  onEnded: () => void = () => {};

  private stream: MediaStream | null = null;
  private detect: Detect | null = null;
  private every = JSQR_EVERY;
  private timer = 0;
  private gen = 0;

  constructor(private video: HTMLVideoElement) {}

  get live() {
    return !!this.stream;
  }

  /** Open the rear camera and start decoding. Throws CameraError. */
  async start(): Promise<void> {
    this.stop();
    const gen = ++this.gen;
    if (!navigator.mediaDevices?.getUserMedia) throw new CameraError('unsupported');

    if (!this.detect) {
      try {
        if (await hasNativeQr()) {
          this.detect = nativeDetect();
          this.every = NATIVE_EVERY;
        } else {
          this.detect = await loadJsqr();
        }
      } catch {
        throw new CameraError('decoder');
      }
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      throw new CameraError(problemOf(e));
    }
    if (gen !== this.gen) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    stream.getVideoTracks()[0]?.addEventListener('ended', () => {
      if (this.stream === stream) {
        this.stop();
        this.onEnded();
      }
    });
    const v = this.video;
    v.setAttribute('playsinline', '');
    v.muted = true;
    v.srcObject = stream;
    await v.play().catch(() => {});
    this.loop(gen);
  }

  stop() {
    this.gen++;
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  private loop(gen: number) {
    const tick = async () => {
      if (gen !== this.gen) return;
      if (!this.paused && this.detect && this.video.readyState >= 2) {
        try {
          const text = await this.detect(this.video);
          if (text && gen === this.gen && !this.paused) this.onCode(text);
        } catch {
          /* a bad frame; try the next one */
        }
      }
      if (gen === this.gen) this.timer = window.setTimeout(tick, this.every);
    };
    void tick();
  }
}
