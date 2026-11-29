import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initialState, evaluate, dueNotices, markDelivered, emailText } from '../src/monitor/state.mjs';
import { readQueue, readAudit, saveState } from '../src/monitor/io.mjs';
const t = Date.parse('2026-11-29T12:00:00Z'), minute = 60_000;
const jobKey = 'a'.repeat(64);
const sample = (count = 0) => ({ queue: { count, oldestAt: null }, events: [], auditCursor: { ino: 1, offset: 0 } });
const failure = { event: 'writeback_record_failed', level: 'ERROR', timestamp: new Date(t).toISOString(), jobKey, errorCode: 'EHR_ENCOUNTER_SELECTION_FAILED', message: 'private patient name and note' };
test('failure alerts deduplicate across retries/restarts; retirement escalates; emails exclude raw fields', () => {
 let s = evaluate(initialState(t), { ...sample(), events: [failure] }, t);
 const notices = dueNotices(s, t); assert.equal(notices.length, 1);
 assert.doesNotMatch(emailText(s, notices, t), /private patient/);
 s = markDelivered(s, notices, t);
 s = evaluate(JSON.parse(JSON.stringify(s)), { ...sample(), events: [failure] }, t + 5 * minute);
 assert.equal(Object.keys(s.pending).length, 0);
 s = evaluate(s, { ...sample(), events: [{ ...failure, event: 'writeback_record_retry_exhausted', errorCode: undefined }] }, t + 10 * minute);
 assert.equal(dueNotices(s, t + 10 * minute).length, 0);
 assert.equal(dueNotices(s, t + 15 * minute)[0][1].code, 'RETRY_EXHAUSTED');
});
test('high queue requires continuous observations spanning 15 minutes; spikes do not alert', () => {
 let s = initialState(t);
 for (let i = 0; i <= 2; i++) s = evaluate(s, sample(12 + i), t + i * 5 * minute);
 assert.ok(!s.pending['condition:QUEUE_HIGH']);
 s = evaluate(s, sample(20), t + 15 * minute); assert.ok(s.pending['condition:QUEUE_HIGH']);
 s = markDelivered(s, dueNotices(s, t + 15 * minute), t + 15 * minute);
 s = evaluate(s, sample(0), t + 20 * minute); assert.ok(s.pending['recovery:QUEUE_HIGH']);
 assert.ok(!s.pending['condition:QUEUE_HIGH']);
 let spike = evaluate(initialState(t), sample(30), t);
 spike = evaluate(spike, sample(0), t + 5 * minute);
 assert.ok(!spike.pending['condition:QUEUE_HIGH']);
});
test('missed samples and API outages reset continuous backlog timing', () => {
 let s = evaluate(initialState(t), sample(12), t);
 s = evaluate(s, sample(12), t + 20 * minute); assert.ok(!s.pending['condition:QUEUE_HIGH']);
 s = evaluate(s, { ...sample(), sourceError: true }, t + 25 * minute);
 assert.ok(s.pending['condition:SOURCE_UNAVAILABLE']);
 s = evaluate(s, sample(12), t + 30 * minute); assert.ok(!s.pending['condition:QUEUE_HIGH']);
});
test('stopped worker alerts only with pending work, old record alerts even below size threshold', () => {
 let s = evaluate(initialState(t), sample(), t + 15 * minute);
 assert.ok(!s.pending['condition:WRITER_INACTIVE']);
 s = evaluate(s, sample(1), t + 20 * minute); assert.ok(s.pending['condition:WRITER_INACTIVE']);
 s = evaluate(s, { ...sample(1), events: [{ event: 'writeback_queue_loaded', timestamp: new Date(t + 21 * minute).toISOString() }] }, t + 21 * minute);
 assert.ok(!s.pending['condition:WRITER_INACTIVE']);
 let old = initialState(t);
 for (let i = 0; i <= 3; i++) old = evaluate(old, { ...sample(1), queue: { count: 1, oldestAt: t - 40 * minute } }, t + i * 5 * minute);
 assert.ok(old.pending['condition:QUEUE_OLD']);
});
test('SMTP failure preserves pending notifications; persistent condition reminders wait six hours', async () => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'monitor-state-'));
 try {
  let s = evaluate(initialState(t), { ...sample(), sourceError: true, events: [failure] }, t);
  await saveState(path.join(dir, 'state.json'), s);
  s = JSON.parse(await fs.readFile(path.join(dir, 'state.json')));
  assert.equal(dueNotices(s, t).length, 2);
  s = markDelivered(s, dueNotices(s, t), t);
  s = evaluate(s, { ...sample(), sourceError: true }, t + minute);
  assert.equal(dueNotices(s, t + minute).length, 0);
  s = evaluate(s, { ...sample(), sourceError: true }, t + 6 * 60 * minute);
  assert.equal(dueNotices(s, t + 6 * 60 * minute).length, 1);
 } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('audit reader preserves partial lines, supports rotation, and advances byte cursor', async () => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'monitor-audit-')); const file = path.join(dir, 'audit');
 try {
  await fs.writeFile(file, JSON.stringify(failure) + '\n{"event":');
  const first = await readAudit(file, null); assert.equal(first.events.length, 1);
  await fs.appendFile(file, '"complete"}\n');
  const next = await readAudit(file, first.auditCursor); assert.deepEqual(next.events, [{ event: 'complete' }]);
  assert.equal((await readAudit(file, next.auditCursor)).events.length, 0);
  await fs.rename(file, file + '.old'); await fs.writeFile(file, '{"event":"rotated"}\n');
  assert.equal((await readAudit(file, next.auditCursor)).events[0].event, 'rotated');
 } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
const org = '00000000-0000-4000-8000-000000000001';
const row = (n, overrides = {}) => ({ org_id: org, scribe_job_id: `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`, attestation: { attested_at: `2026-11-29T12:00:00.00000${n}Z` }, ...overrides });
const config = { input: 'http', apiUrl: 'https://example.test/rpc', orgId: org, timeoutMs: 5000, cursorFile: '/must-not-be-read', requestFile: '/must-not-be-read' };
test('queue scan covers all pages even server-capped pages and preserves exact cursor; never acknowledges', async () => {
 const calls = []; const pages = [[row(1)], [row(2)], []];
 const result = await readQueue(config, {}, { fetchImpl: async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return new Response(JSON.stringify(pages.shift())); } });
 assert.equal(result.count, 2); assert.equal(result.capped, false);
 assert.deepEqual(calls[0].body, { p_limit: 100 });
 assert.equal(calls[1].body.p_after_attested_at, '2026-11-29T12:00:00.000001Z');
 assert.ok(calls.every(c => c.url === config.apiUrl));
});
test('queue scan refuses wrong org, repeated cursor and HTTP failure; cap is labelled', async () => {
 await assert.rejects(readQueue(config, {}, { fetchImpl: async () => new Response(JSON.stringify([row(1, { org_id: 'other' })])) }), /SCOPE/);
 await assert.rejects(readQueue(config, {}, { fetchImpl: async () => new Response(JSON.stringify([row(1)])) }), /CURSOR/);
 await assert.rejects(readQueue(config, {}, { fetchImpl: async () => new Response('', { status: 503 }) }), /API_FAILED/);
 const capped = await readQueue(config, {}, { maxPages: 1, fetchImpl: async () => new Response(JSON.stringify([row(1)])) });
 assert.equal(capped.capped, true);
});
