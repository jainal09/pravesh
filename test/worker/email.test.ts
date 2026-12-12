import { beforeAll, describe, expect, it } from 'vitest';
import type { EmailBatch, EmailSummary, RegistrantPage, Stats } from '../../src/shared/api';
import { renderPassEmail } from '../../src/worker/email';
import { Client, adminClient, importRows, person, tokenOf } from './helpers';

let admin: Client;

const csvEmails = (csv: string) =>
  csv.replace(/^﻿/, '').trim().split('\r\n').slice(1).map((l) => l.split(',')[1]).sort();

beforeAll(async () => {
  admin = await adminClient();
  await importRows(admin, [1, 2, 3].map((i) => person(i, ['lunch'])));
  await admin.post('/api/admin/email/release');
});

describe('mail merge (acceptance 9)', () => {
  it('exports not-yet-emailed people, and after "mark" the next export skips them', async () => {
    const { batch } = await admin.post<{ batch: EmailBatch }>('/api/admin/email/batches', { scope: 'new' });
    expect(batch).toMatchObject({ scope: 'new', count: 3, markedAt: null, by: 'boss' });

    const res = await admin.req('GET', `/api/admin/email/batches/${batch.id}/csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    expect(res.headers.get('content-disposition')).toMatch(/attachment/);
    const csv = await res.text();
    expect(csv.replace(/^﻿/, '').split('\r\n')[0]).toBe('name,email,pass_url');
    expect(csv).toContain(`Person 001,person1@example.com,https://pravesh.test/p/${await tokenOf('person1@example.com')}`);
    expect(csvEmails(csv)).toEqual(['person1@example.com', 'person2@example.com', 'person3@example.com']);

    // New registrations arrive before the merge is sent: they are not part of this batch.
    await importRows(admin, [person(4, ['lunch']), person(5, ['quiz'])]);
    const { marked } = await admin.post(`/api/admin/email/batches/${batch.id}/mark`);
    expect(marked).toBe(3);
    expect(await admin.post(`/api/admin/email/batches/${batch.id}/mark`)).toEqual({ marked: 0 });

    // The new people wait for Send new emails, for a CSV export as for the sheet.
    expect(await admin.get<EmailSummary>('/api/admin/email')).toMatchObject({ notEmailed: 0, held: 2 });
    expect(await admin.post('/api/admin/email/release')).toEqual({ released: 2 });
    const next = await admin.post<{ batch: EmailBatch }>('/api/admin/email/batches', { scope: 'new' });
    expect(next.batch.count).toBe(2);
    const csv2 = await (await admin.req('GET', `/api/admin/email/batches/${next.batch.id}/csv`)).text();
    expect(csvEmails(csv2)).toEqual(['person4@example.com', 'person5@example.com']);

    const all = await admin.post<{ batch: EmailBatch }>('/api/admin/email/batches', { scope: 'all' });
    expect(all.batch.count).toBe(5);
  });

  it('keeps the emailed counters and flags in step', async () => {
    const sum = await admin.get<EmailSummary>('/api/admin/email');
    expect(sum).toMatchObject({ total: 5, emailed: 3, notEmailed: 2 });
    expect(sum.batches.map((b) => b.count)).toEqual([5, 2, 3]);
    expect(sum.batches[2].markedAt).toBeGreaterThan(0);
    expect((await admin.get<Stats>('/api/admin/stats')).emailed).toBe(3);
    const page = await admin.get<RegistrantPage>('/api/admin/registrants?q=person1@');
    expect(page.rows[0].emailed).toBe(true);
    await admin.post('/api/admin/email/batches/9999/mark', {}, 404);
  });

  it('renders a short template with the name and pass link', async () => {
    const t = await admin.get('/api/admin/email/template');
    expect(t.subject).toBe('Your entry pass for QUIZCON: Asha Patel');
    expect(t.text).toContain('https://pravesh.test/p/');
    expect(t.text).toContain('Show the QR code on the pass at the registration desk');
    expect(t.text).toContain('registration code: QC-0123');
    expect(t.text).toContain('reply to this email');
    const m = renderPassEmail({ name: '<Ravi & Co>', eventName: 'QUIZCON', passUrl: 'https://x.test/p/abc' });
    expect(m.html).toContain('&lt;Ravi &amp; Co&gt;');
    expect(m.text).toContain('Dear <Ravi & Co>,');
  });
});
