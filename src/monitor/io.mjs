import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_RESPONSE_FIELDS } from '../integrations/care1960-api.mjs';
const atPath = (obj, key) => key ? key.split('.').reduce((v, p) => v?.[p], obj) : obj;
// Independent full-queue scan: never consumes the writer's durable cursor.
export async function readQueue(config, secrets, { fetchImpl = fetch, maxPages = 100 } = {}) {
  if (config.input !== 'http') throw new Error('MONITOR_HTTP_SOURCE_REQUIRED');
  const fields = { ...DEFAULT_RESPONSE_FIELDS, ...config.fields };
  let cursor = {}, count = 0, oldestAt = null;
  const seen = new Set();
  const deadline = AbortSignal.timeout(90_000);
  for (let page = 0; page < maxPages; page++) {
    const response = await fetchImpl(config.apiUrl, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([deadline, AbortSignal.timeout(config.timeoutMs)]),
      headers: { apikey: secrets.care1960ApiKey, Authorization: `Bearer ${secrets.care1960BearerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_limit: 100, ...cursor })
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('QUEUE_API_FAILED'); }
    // Bound each response; clinical content exists only transiently in memory.
    const reader = response.body.getReader(); let bytes = 0; const chunks = [];
    try { while (true) { const { done, value } = await reader.read(); if (done) break;
      bytes += value.length; if (bytes > 10 * 1024 * 1024) throw new Error('QUEUE_RESPONSE_TOO_LARGE'); chunks.push(value);
    } } finally { await reader.cancel().catch(() => {}); }
    const rows = atPath(JSON.parse(Buffer.concat(chunks).toString('utf8')), config.recordsPath ?? '');
    if (!Array.isArray(rows)) throw new Error('QUEUE_RESPONSE_INVALID');
    if (!rows.length) return { count, oldestAt, capped: false };
    for (const row of rows) {
      const id = atPath(row, fields.jobId), at = atPath(row, fields.attestedAt);
      if (atPath(row, fields.orgId) !== config.orgId || typeof id !== 'string'
        || !/^[a-f0-9-]{36}$/i.test(id) || !Number.isFinite(Date.parse(at)) || seen.has(id)) {
        throw new Error('QUEUE_SCOPE_OR_CURSOR_INVALID');
      }
      seen.add(id); count++; oldestAt = Math.min(oldestAt ?? Infinity, Date.parse(at));
    }
    const last = rows.at(-1);
    cursor = { p_after_attested_at: atPath(last, fields.attestedAt), p_after_scribe_job_id: atPath(last, fields.jobId) };
    // Do not infer end from the page size: the API may enforce a smaller limit.
  }
  return { count, oldestAt, capped: true };
}
export async function readAudit(file, cursor) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const same = cursor && cursor.ino === stat.ino && cursor.offset <= stat.size;
    let start = same ? cursor.offset : Math.max(0, stat.size - 4 * 1024 * 1024);
    const buf = Buffer.alloc(Math.min(stat.size - start, 4 * 1024 * 1024));
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    const end = buf.subarray(0, bytesRead).lastIndexOf(10);
    if (end < 0) return { events: [], auditCursor: { ino: stat.ino, offset: start } };
    const skip = !same && start > 0 ? buf.indexOf(10) + 1 : 0;
    const events = buf.subarray(skip, end + 1).toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    return { events, auditCursor: { ino: stat.ino, offset: start + end + 1 } };
  } finally { await handle.close(); }
}
export async function saveState(file, state) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const h = await fs.open(temp, 'wx', 0o600);
    try { await h.writeFile(JSON.stringify(state)); await h.sync(); } finally { await h.close(); }
    await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
}
