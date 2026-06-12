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

const HOMOGLYPHS = {
  'a': 'а', 'c': 'с', 'e': 'е', 'i': 'і', 'j': 'ј', 'o': 'о', 'p': 'р', 'x': 'х', 'y': 'у',
  'A': 'А', 'B': 'В', 'C': 'С', 'E': 'Е', 'H': 'Н', 'I': 'І', 'J': 'Ј', 'K': 'К', 'M': 'М', 'O': 'О', 'P': 'Р', 'S': 'Ѕ', 'T': 'Т', 'X': 'Х', 'Y': 'Ү',
};

export function toParseltongue(text, ratio = 0.3) {
  let result = '';
  for (const char of text) {
    if (HOMOGLYPHS[char] && Math.random() < ratio) {
      result += HOMOGLYPHS[char];
    } else {
      result += char;
    }
  }
  return result;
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