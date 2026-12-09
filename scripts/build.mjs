// Builds the browser side of Pravesh.
//
//   src/pages/<name>.html  +  src/client/<name>.ts   ->  public/<name>.html + public/assets/<name>-<hash>.{js,css}
//   src/pages/pass.html    +  src/client/pass.ts     ->  src/worker/generated/pass-html.ts (everything inlined)
//   src/client/sw.ts                                  ->  public/sw.js
//   src/pages/static/*                                ->  public/*
//
// Template placeholders: <!--HEAD--> (styles), <!--SCRIPT--> (script), {{FAVICON}}, {{LOGO}}, {{ORG_LOGO}}, {{BULB}}.
// The pass template also keeps <!--DATA--> for the Worker to fill in.
//
// PV_OUT=/some/dir writes public/ and generated/ under that directory instead (for parallel checks).

import * as esbuild from 'esbuild';
import { gzipSync } from 'node:zlib';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, basename, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outRoot = process.env.PV_OUT ?? root;
const pub = join(outRoot, 'public');
const assets = join(pub, 'assets');
const genDir = process.env.PV_OUT ? join(outRoot, 'generated') : join(root, 'src/worker/generated');
const pagesDir = join(root, 'src/pages');
const clientDir = join(root, 'src/client');

const BUDGET = { pass: 30 * 1024, scan: 60 * 1024, manual: 80 * 1024, help: 25 * 1024 };
const target = ['es2020', 'safari14.1', 'chrome90', 'firefox90'];

const logoSvg = readFileSync(join(pagesDir, 'static/logo.svg'), 'utf8').trim();
const faviconData = 'data:image/svg+xml,' + encodeURIComponent(logoSvg);
const logoInline = logoSvg.replace('<svg ', '<svg class="logo" aria-hidden="true" ');
// The organiser's logo (the university's): a file for the regular pages, inlined into the pass so
// the pass stays one request and is in the saved offline copy.
const orgLogoData = 'data:image/webp;base64,' + readFileSync(join(pagesDir, 'static/org-logo.webp')).toString('base64');
// The lightbulb of the dark mode switch on every page; its glass (.bulb-glass) is filled in while dark mode is on.
const bulbSvg =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="bulb-glass" d="M9.5 15.5c0-1.4-.5-2.3-1.4-3.3a5.5 5.5 0 1 1 7.8 0c-.9 1-1.4 1.9-1.4 3.3z"/><path d="M9.5 18.5h5M10.5 21.5h3"/></svg>';

const gz = (s) => gzipSync(typeof s === 'string' ? Buffer.from(s) : s, { level: 9 }).length;
const kb = (n) => (n / 1024).toFixed(1) + ' KB';

rmSync(assets, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });
mkdirSync(genDir, { recursive: true });
for (const f of readdirSync(pub)) if (f.endsWith('.html')) rmSync(join(pub, f));
cpSync(join(pagesDir, 'static'), pub, { recursive: true });

const pages = readdirSync(pagesDir).filter((f) => f.endsWith('.html')).map((f) => basename(f, '.html'));
const report = [];
let failed = false;

// ---------- Regular pages: one esbuild run with code splitting ----------
const regular = pages.filter((p) => p !== 'pass' && existsSync(join(clientDir, `${p}.ts`)));
let meta = { outputs: {} };
if (regular.length) {
  const res = await esbuild.build({
    entryPoints: Object.fromEntries(regular.map((p) => [p, join(clientDir, `${p}.ts`)])),
    outdir: assets,
    bundle: true,
    splitting: true,
    format: 'esm',
    minify: true,
    sourcemap: false,
    target,
    entryNames: '[name]-[hash]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: '[name]-[hash]',
    metafile: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  meta = res.metafile;
}

/** Output files of an entry: its JS, its CSS, and the JS chunks it imports statically. */
function entryOutputs(name) {
  const outs = meta.outputs;
  const key = Object.keys(outs).find((k) => outs[k].entryPoint && basename(outs[k].entryPoint) === `${name}.ts`);
  if (!key) return null;
  const seen = new Set();
  const walk = (k) => {
    if (seen.has(k)) return;
    seen.add(k);
    for (const imp of outs[k].imports ?? []) if (imp.kind === 'import-statement') walk(imp.path);
  };
  walk(key);
  const css = outs[key].cssBundle;
  return { js: key, css, all: [...seen, ...(css ? [css] : [])] };
}

// metafile paths are relative to the working directory
const url = (outPath) => '/' + relative(pub, resolve(outPath)).split('\\').join('/');

for (const name of pages.filter((p) => p !== 'pass')) {
  let html = readFileSync(join(pagesDir, `${name}.html`), 'utf8');
  const o = regular.includes(name) ? entryOutputs(name) : null;
  const head = o?.css ? `<link rel="stylesheet" href="${url(o.css)}">` : '';
  const script = o ? `<script type="module" src="${url(o.js)}"></script>` : '';
  html = html
    .replace('<!--HEAD-->', head)
    .replace('<!--SCRIPT-->', script)
    .replaceAll('{{FAVICON}}', '/favicon.svg')
    .replaceAll('{{ORG_LOGO}}', '/org-logo.webp')
    .replaceAll('{{LOGO}}', logoInline)
    .replaceAll('{{BULB}}', bulbSvg);
  writeFileSync(join(pub, `${name}.html`), html);
  const bytes = gz(html) + (o ? o.all.reduce((n, f) => n + gz(readFileSync(resolve(f))), 0) : 0);
  report.push([name, bytes, BUDGET[name]]);
}

// ---------- Pass page: single inlined document ----------
{
  let html = readFileSync(join(pagesDir, 'pass.html'), 'utf8');
  let js = '';
  let css = '';
  if (existsSync(join(clientDir, 'pass.ts'))) {
    const res = await esbuild.build({
      entryPoints: [join(clientDir, 'pass.ts')],
      outdir: join(outRoot, '.pass-tmp'),
      bundle: true,
      format: 'iife',
      minify: true,
      target,
      write: false,
      legalComments: 'none',
      logLevel: 'warning',
    });
    for (const f of res.outputFiles) {
      if (f.path.endsWith('.js')) js = f.text;
      if (f.path.endsWith('.css')) css = f.text;
    }
  }
  html = html
    .replace('<!--HEAD-->', css ? `<style>${css}</style>` : '')
    .replace('<!--SCRIPT-->', js ? `<script>${js.replace(/<\/script/gi, '<\\/script')}</script>` : '')
    .replaceAll('{{FAVICON}}', faviconData)
    .replaceAll('{{ORG_LOGO}}', orgLogoData)
    .replaceAll('{{LOGO}}', logoInline)
    .replaceAll('{{BULB}}', bulbSvg);
  if (!html.includes('<!--DATA-->')) throw new Error('src/pages/pass.html must contain <!--DATA-->');
  writeFileSync(
    join(genDir, 'pass-html.ts'),
    `// Generated by scripts/build.mjs. Do not edit.\nexport const PASS_HTML = ${JSON.stringify(html)};\n`,
  );
  const sample = JSON.stringify({ token: 'x'.repeat(22), name: 'Sample Attendee Name', regs: 31, eventName: 'QUIZCON', passUrl: 'https://pravesh.example.workers.dev/p/' + 'x'.repeat(22), v: 3, last: { r: 'ok', k: 'lunch', l: 'Lunch', t: 1765000000000 } });
  report.push(['pass', gz(html.replace('<!--DATA-->', sample)), BUDGET.pass]);
}

// ---------- Service worker (unhashed, scope /p/) ----------
if (existsSync(join(clientDir, 'sw.ts'))) {
  await esbuild.build({
    entryPoints: [join(clientDir, 'sw.ts')],
    outfile: join(pub, 'sw.js'),
    bundle: true,
    format: 'iife',
    minify: true,
    target,
    logLevel: 'warning',
  });
}

writeFileSync(
  join(pub, '_headers'),
  `/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n/sw.js\n  Cache-Control: no-cache\n`,
);

// ---------- Report ----------
console.log('\nFirst-load size (gzip, HTML + CSS + JS, lazy chunks excluded)');
for (const [name, bytes, budget] of report) {
  const over = budget && bytes > budget;
  if (over) failed = true;
  console.log(`  ${name.padEnd(8)} ${kb(bytes).padStart(9)}${budget ? `  / ${kb(budget)}${over ? '  OVER BUDGET' : ''}` : ''}`);
}
const lazy = Object.keys(meta.outputs).filter((k) => k.includes('/chunks/'));
if (lazy.length) {
  console.log('Chunks');
  for (const k of lazy) console.log(`  ${basename(k).padEnd(40)} ${kb(gz(readFileSync(resolve(k)))).padStart(9)}`);
}
if (failed) {
  console.error('\nBuild failed: a page is over its size budget.');
  process.exit(1);
}
