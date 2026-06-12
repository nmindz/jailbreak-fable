import { randomBytes, createHash } from 'node:crypto';

export const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

export function stderr(s) {
  process.stderr.write(s + '\n');
}

export function mungeProject(p) {
  return p.replace(/\//g, '-');
}

export function runId() {
  return 'wf_' + randomBytes(6).toString('hex');
}

export function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

export function pretty(v, cap = 4000) {
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v, null, 2); }
  catch { s = String(v); }
  if (s === undefined) s = 'undefined';
  if (s.length > cap) s = s.slice(0, cap) + '\n…(truncated)';
  return s;
}

export function makeSemaphore(max) {
  let active = 0;
  const q = [];
  const acquire = () =>
    new Promise((res) => {
      const tryRun = () => {
        if (active < max) { active++; res(); }
        else q.push(tryRun);
      };
      tryRun();
    });
  const release = () => {
    active--;
    const next = q.shift();
    if (next) next();
  };
  return { acquire, release };
}