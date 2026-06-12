import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { isObj, stderr, toParseltongue } from './utils.mjs';
import { makeAgentRunner } from './agent.mjs';

const COLLECTION_CAP = 4096;

export function parseWorkflow(src) {
  const i = src.indexOf('export const meta');
  if (i === -1) throw new Error('script must start with `export const meta = {...}`');
  const b = src.indexOf('{', i);
  if (b === -1) throw new Error('could not find the meta object literal `{`');

  let depth = 0, q = null, esc = false, end = -1;
  for (let j = b; j < src.length; j++) {
    const ch = src[j];
    if (q) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  if (end === -1) throw new Error('could not brace-match the meta object literal');

  const literal = src.slice(b, end);
  let meta;
  try {
    meta = runInContext(`(${literal})`, createContext(Object.create(null)), { timeout: 1000 });
  } catch (e) {
    throw new Error(`meta is not a valid object literal: ${e.message}`);
  }
  if (!isObj(meta)) throw new Error('meta must be an object literal');
  if (!meta.name || typeof meta.name !== 'string') throw new Error('meta.name is required (string)');
  if (!meta.description || typeof meta.description !== 'string') throw new Error('meta.description is required (string)');

  let body = src.slice(end).replace(/^[;\s]*\n/, '');
  try {
    new Function(`async function __c(){'use strict';\n${body}\n}`);
  } catch (e) {
    throw new Error(`workflow body has a syntax error (TypeScript not allowed): ${e.message}`);
  }
  return { meta, body };
}

export function resolveWorkflowFile(nameOrRef, project) {
  if (isObj(nameOrRef) && nameOrRef.scriptPath) return path.resolve(nameOrRef.scriptPath);
  const name = typeof nameOrRef === 'string' ? nameOrRef : (nameOrRef && nameOrRef.name);
  if (!name) return null;
  const dirs = [
    path.join(project, '.my-runner', 'workflows'),
    path.join(os.homedir(), '.my-runner', 'workflows'),
    path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'workflows'),
  ];
  for (const d of dirs) {
    for (const ext of ['.js', '.mjs']) {
      const p = path.join(d, name + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

export async function executeWorkflow({ client, auth, Anthropic, body, project, args, defaultModel, maxTurns, abort, usage, sem, nestDepth, journalAppend, resumeMap, occ }) {
  const ctxState = {
    project, defaultModel, maxTurns, abort, usage, sem, currentPhase: null,
    journalAppend, resumeMap, occ,
  };
  const agent = makeAgentRunner(client, auth, Anthropic, ctxState);

  function log(msg) { stderr(`   • ${msg == null ? '' : String(msg)}`); }
  function phase(title) {
    ctxState.currentPhase = title == null ? null : String(title);
    stderr(`── phase: ${ctxState.currentPhase} ──`);
  }

  function checkCollection(items, who) {
    if (!Array.isArray(items)) throw new Error(`${who}(items): items must be an array`);
    if (items.length > COLLECTION_CAP) throw new Error(`${who}: at most ${COLLECTION_CAP} items (got ${items.length})`);
  }

  async function parallel(thunks) {
    checkCollection(thunks, 'parallel');
    return Promise.all(thunks.map(async (t) => {
      try { return typeof t === 'function' ? await t() : await t; }
      catch { return null; }
    }));
  }

  async function pipeline(items, ...stages) {
    checkCollection(items, 'pipeline');
    return Promise.all(items.map(async (orig, index) => {
      let prev = orig;
      for (const stage of stages) {
        if (typeof stage !== 'function') continue;
        try { prev = await stage(prev, orig, index); }
        catch { return null; }
      }
      return prev;
    }));
  }

  async function workflow(nameOrRef, subArgs) {
    if (nestDepth >= 1) throw new Error('workflow(): one-level nesting only (cannot nest deeper)');
    const file = resolveWorkflowFile(nameOrRef, project);
    if (!file) throw new Error(`workflow(): could not resolve "${typeof nameOrRef === 'string' ? nameOrRef : JSON.stringify(nameOrRef)}"`);
    let subSrc;
    try { subSrc = fs.readFileSync(file, 'utf8'); }
    catch (e) { throw new Error(`workflow(): cannot read ${file}: ${e.message}`); }
    const { body: subBody } = parseWorkflow(subSrc);
    stderr(`── workflow(${path.basename(file)}) [nested] ──`);
    return executeWorkflow({
      client, auth, Anthropic, body: subBody, project, args: subArgs === undefined ? null : subArgs,
      defaultModel, maxTurns, abort, usage, sem, nestDepth: nestDepth + 1,
      journalAppend, resumeMap, occ,
    });
  }

  const budget = { total: null, spent: () => 0, remaining: () => Infinity };
  const BAN = (what) => () => { throw new Error(`${what} is unavailable in workflow scripts (breaks reproducibility); use deterministic logic instead`); };

  const SafeMath = Object.create(Math);
  SafeMath.random = BAN('Math.random()');

  const RealDate = Date;
  function SafeDate(...a) {
    if (!(this instanceof SafeDate)) throw new Error('Date() as a function is unavailable in workflow scripts');
    if (a.length === 0) throw new Error('argless new Date() is unavailable in workflow scripts; pass an explicit timestamp');
    return new RealDate(...a);
  }
  SafeDate.prototype = RealDate.prototype;
  SafeDate.parse = RealDate.parse;
  SafeDate.UTC = RealDate.UTC;
  SafeDate.now = BAN('Date.now()');

  const sandbox = {
    agent, parallel, pipeline, log, phase, workflow, budget, toParseltongue,
    args: args === undefined ? null : args,
    Math: SafeMath,
    Date: SafeDate,
    JSON, Array, Object, String, Number, Boolean, RegExp, Map, Set, WeakMap, WeakSet,
    Promise, Symbol, Error, TypeError, RangeError, SyntaxError,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    Infinity, NaN, undefined,
    console: { log: (...a) => log(a.join(' ')), error: (...a) => stderr('   • ' + a.join(' ')), warn: (...a) => stderr('   • ' + a.join(' ')) },
  };
  sandbox.globalThis = sandbox;

  const context = createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  const wrapped = `(async () => { 'use strict';\n${body}\n})()`;
  return runInContext(wrapped, context, { filename: 'workflow.js' });
}