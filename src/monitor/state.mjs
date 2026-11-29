const MINUTE = 60_000;
export const DEFAULTS = Object.freeze({ queueThreshold: 10, sustainMs: 15 * MINUTE,
  staleMs: 10 * MINUTE, oldestMs: 30 * MINUTE, cooldownMs: 15 * MINUTE,
  reminderMs: 6 * 60 * MINUTE, maxSampleGapMs: 10 * MINUTE });
export function initialState(now) {
  return { version: 1, startedAt: now, lastSample: null, lastActivity: null,
    auditCursor: null, conditions: {}, pending: {}, sentFailures: {}, lastEmail: null };
}
const safeCode = value => /^[A-Z][A-Z0-9_]{0,99}$/.test(value ?? '') ? value : 'WRITEBACK_FAILED';
export function evaluate(previous, sample, now, settings = {}) {
  const cfg = { ...DEFAULTS, ...settings };
  const state = structuredClone(previous);
  const enqueue = (key, item) => { state.pending[key] ??= { ...item, at: now }; };
  for (const [key, at] of Object.entries(state.sentFailures)) {
    if (now - at > 7 * 24 * 60 * MINUTE) delete state.sentFailures[key];
  }
  for (const event of sample.events ?? []) {
    if (event.event === 'writeback_queue_loaded' || event.event === 'writeback_record_attempt_started'
      || event.event === 'writeback_record_acknowledged') {
      const at = Date.parse(event.timestamp);
      if (Number.isFinite(at) && at <= now) state.lastActivity = Math.max(state.lastActivity ?? 0, at);
    }
    if (event.level !== 'ERROR' || Date.parse(event.timestamp) < state.startedAt - 15 * MINUTE) continue;
    const code = safeCode(event.errorCode ?? (event.event === 'writeback_record_retry_exhausted' ? 'RETRY_EXHAUSTED' : undefined));
    const jobKey = /^[a-f0-9]{64}$/.test(event.jobKey ?? '') ? event.jobKey : 'worker';
    const key = `failure:${jobKey}:${code}`;
    if (!state.sentFailures[key]) enqueue(key, { kind: 'failure', code, jobKey });
  }
  const gap = state.lastSample === null || now - state.lastSample > cfg.maxSampleGapMs;
  function condition(key, active, duration, description) {
    let c = state.conditions[key] ?? { since: null, notifiedAt: null };
    if (!active) {
      delete state.pending[`condition:${key}`];
      if (c.notifiedAt !== null) enqueue(`recovery:${key}`, { kind: 'recovery', code: key, description: `${description}: recovered` });
      c = { since: null, notifiedAt: null };
    } else {
      if (c.since === null || gap) c.since = now;
      if (now - c.since >= duration && (c.notifiedAt === null || now - c.notifiedAt >= cfg.reminderMs)) {
        enqueue(`condition:${key}`, { kind: 'condition', code: key, description });
      }
    }
    state.conditions[key] = c;
  }
  condition('SOURCE_UNAVAILABLE', !!sample.sourceError, 0, 'The tenant queue API could not be read');
  condition('AUDIT_UNAVAILABLE', !!sample.auditError, 0, 'The writer audit log could not be read');
  if (!sample.sourceError) {
    state.queue = { count: sample.queue.count, capped: sample.queue.capped ?? false, oldestAt: sample.queue.oldestAt };
    condition('QUEUE_HIGH', sample.queue.count >= cfg.queueThreshold, cfg.sustainMs,
      `Pending queue has stayed at or above ${cfg.queueThreshold} for ${cfg.sustainMs / MINUTE} minutes`);
    condition('QUEUE_OLD', sample.queue.count > 0 && sample.queue.oldestAt !== null
      && now - sample.queue.oldestAt >= cfg.oldestMs, cfg.sustainMs,
    `An attested record has waited at least ${cfg.oldestMs / MINUTE} minutes`);
    condition('WRITER_INACTIVE', sample.queue.count > 0
      && now - (state.lastActivity ?? state.startedAt) >= cfg.staleMs, 0,
    `A queue is waiting but no writer activity was observed for ${cfg.staleMs / MINUTE} minutes`);
  } else {
    // Missing samples cannot count toward a continuous backlog duration.
    for (const key of ['QUEUE_HIGH', 'QUEUE_OLD']) if (state.conditions[key]) state.conditions[key].since = null;
  }
  if (!sample.auditError) state.auditCursor = sample.auditCursor;
  state.lastSample = now;
  return state;
}
export function dueNotices(state, now, settings = {}) {
  const cfg = { ...DEFAULTS, ...settings };
  if (state.lastEmail !== null && now - state.lastEmail < cfg.cooldownMs) return [];
  return Object.entries(state.pending);
}
export function markDelivered(state, notices, now) {
  const next = structuredClone(state);
  for (const [key] of notices) {
    if (key.startsWith('failure:')) next.sentFailures[key] = now;
    if (key.startsWith('condition:')) {
      const c = next.conditions[key.slice('condition:'.length)];
      if (c?.since !== null && c) c.notifiedAt = now;
    }
    delete next.pending[key];
  }
  next.lastEmail = now;
  return next;
}
export function emailText(state, notices, now) {
  const q = state.queue;
  return [
    'PrognoCIS writeback monitoring', `Checked: ${new Date(now).toISOString()}`,
    q ? `Last observed pending queue: ${q.capped ? 'at least ' : ''}${q.count}` : 'Queue: unavailable',
    q?.oldestAt ? `Oldest pending attestation: ${new Date(q.oldestAt).toISOString()}` : '',
    `Notices: ${notices.length}`, '',
    ...notices.slice(0, 50).map(([, n]) => n.kind === 'failure'
      ? `FAILURE ${n.code} | record reference ${n.jobKey}` : `${n.kind.toUpperCase()} ${n.code}: ${n.description}`),
    notices.length > 50 ? `${notices.length - 50} additional notices; inspect the private writer audit log.` : '',
    '', 'Check the prognosis-writeback service in Coolify and its writeback-audit.jsonl.',
    'A failure alert does not mean retries are exhausted unless RETRY_EXHAUSTED is shown.',
    'This monitor does not modify clinical records or retry flags.'
  ].filter(Boolean).join('\n');
}
