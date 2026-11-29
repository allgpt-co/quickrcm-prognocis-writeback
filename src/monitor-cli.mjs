import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nodemailer from 'nodemailer';
import { loadConfig } from './runtime/config.mjs';
import { acquireRunLock } from './runtime/lock.mjs';
import { initialState, evaluate, dueNotices, markDelivered, emailText } from './monitor/state.mjs';
import { readQueue, readAudit, saveState } from './monitor/io.mjs';

const args = process.argv.slice(2);
const configAt = args.indexOf('--config');
const stateFile = process.env.MONITOR_STATE_FILE ?? '/app/.monitor/state.json';
function integer(name, fallback) {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(v) || v < 1) throw new Error(`Invalid ${name}`);
  return v;
}
async function main() {
  const c = await loadConfig(configAt < 0 ? 'config/writeback.json' : args[configAt + 1], { sourceOnly: true });
  const auditFile = path.resolve(c.projectRoot, c.runtime.auditFile);
  const cfg = { queueThreshold: integer('MONITOR_QUEUE_THRESHOLD', 10),
    sustainMs: integer('MONITOR_SUSTAIN_MINUTES', 15) * 60_000,
    staleMs: integer('MONITOR_STALE_MINUTES', 10) * 60_000,
    oldestMs: integer('MONITOR_OLDEST_MINUTES', 30) * 60_000 };
  const interval = integer('MONITOR_INTERVAL_SECONDS', 300) * 1000;
  const from = process.env.MONITOR_EMAIL_FROM, to = process.env.MONITOR_EMAIL_TO;
  for (const value of [from, to]) if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(value ?? '')) throw new Error('Invalid monitor email');
  for (const key of ['SMTP_HOST', 'SMTP_USERNAME', 'SMTP_PASSWORD']) if (!process.env[key]) throw new Error(`Missing ${key}`);
  const port = integer('SMTP_PORT', 587);
  const smtp = nodemailer.createTransport({ host: process.env.SMTP_HOST, port, secure: port === 465,
    requireTLS: port !== 465, auth: { user: process.env.SMTP_USERNAME, pass: process.env.SMTP_PASSWORD },
    connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 30_000,
    disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false });
  const send = async (subject, text) => {
    const result = await smtp.sendMail({ from: { name: 'PrognoCIS Writeback Monitor', address: from }, to, subject, text });
    if (!result.accepted?.some(address => address.toLowerCase() === to.toLowerCase())) throw new Error('SMTP_RECIPIENT_NOT_ACCEPTED');
  };
  if (args.includes('--test-email')) {
    await send('[PrognoCIS] Monitoring test', 'Monitoring email delivery test. Checks run every five minutes. New failures and sustained backlog conditions will be reported here. No clinical records were changed.');
    console.log('monitor_test_email_accepted'); smtp.close(); return;
  }
  async function tick() {
    const release = await acquireRunLock(`${stateFile}.lock`, 5 * 60_000);
    try {
      let state;
      try { state = JSON.parse(await fs.readFile(stateFile, 'utf8')); }
      catch (e) { if (e.code !== 'ENOENT') throw e; state = initialState(Date.now()); }
      if (state.version !== 1 || !state.pending || !state.conditions || !state.sentFailures) throw new Error('MONITOR_STATE_INVALID');
      const sample = {};
      const results = await Promise.allSettled([readQueue(c.care1960, c.secrets), readAudit(auditFile, state.auditCursor)]);
      if (results[0].status === 'fulfilled') sample.queue = results[0].value; else sample.sourceError = true;
      if (results[1].status === 'fulfilled') Object.assign(sample, results[1].value); else sample.auditError = true;
      state = evaluate(state, sample, Date.now(), cfg);
      await saveState(stateFile, state); // retain pending notices even if SMTP fails
      const notices = dueNotices(state, Date.now());
      if (notices.length) {
        await send(`[PrognoCIS] ${notices.length} writeback monitoring notice(s)`, emailText(state, notices, Date.now()));
        state = markDelivered(state, notices, Date.now()); await saveState(stateFile, state);
      }
      console.log(JSON.stringify({ event: 'monitor_checked', queue: sample.queue?.count ?? null,
        sourceAvailable: !sample.sourceError, auditAvailable: !sample.auditError, noticesAccepted: notices.length }));
    } finally { await release(); }
  }
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort()); process.once('SIGINT', () => stop.abort());
  do {
    try { await tick(); }
    catch { console.error('monitor_check_failed: check configuration, state permissions, or SMTP delivery'); if (!args.includes('--loop')) { process.exitCode = 1; break; } }
    if (!args.includes('--loop') || stop.signal.aborted) break;
    await delay(interval, undefined, { signal: stop.signal }).catch(() => {});
  } while (!stop.signal.aborted);
  smtp.close();
}
main().catch(() => { console.error('monitor_start_failed: check configuration and required environment variables'); process.exitCode = 1; });
