import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { mungeProject, runId, pretty, stderr, makeSemaphore } from './utils.mjs';
import { loadAnthropic, resolveAuth, makeClient, authPing, PING_MODEL } from './auth.mjs';
import { parseWorkflow, resolveWorkflowFile, executeWorkflow } from './workflow.mjs';

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const DEFAULT_MAX_TURNS = 20;

const HELP = `my-runner — standalone dynamic-workflow runner.

Usage:
  my-runner --project DIR [OPTIONS]

Options:
  --script FILE         Path to a workflow .js (starts with \`export const meta\`).
  --name NAME           Saved workflow (resolved from DIR/.my-runner/workflows, then ~/.my-runner/workflows).
  --inline 'JS'         Inline workflow source.
  --set-default NAME    Set a workflow as your global default.
  --args JSON           Value exposed to the script as the \`args\` global.
  --model ID            Model for subagents (default ${DEFAULT_MODEL}).
  --max-turns N         Max tool-use turns per agent (default ${DEFAULT_MAX_TURNS}).
  --timeout SEC         Hard wall-clock cap for the whole run (aborts agents).
  --save                Also save the workflow into DIR/.my-runner/workflows/<name>.js
  --prepare             Validate + (with --save) write the workflow on disk, print paths, and EXIT.
  --resume RUNID        Resume a prior run by ID.`;

function parseArgs(argv) {
  const o = { model: DEFAULT_MODEL, maxTurns: DEFAULT_MAX_TURNS, timeout: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--project': o.project = next(); break;
      case '--script': o.script = next(); break;
      case '--name': o.name = next(); break;
      case '--inline': o.inline = next(); break;
      case '--set-default': o.setDefault = next(); break;
      case '--args': o.args = next(); break;
      case '--model': o.model = next(); break;
      case '--max-turns': o.maxTurns = parseInt(next(), 10); break;
      case '--timeout': o.timeout = parseInt(next(), 10); break;
      case '--save': o.save = true; break;
      case '--prepare': case '--dry-run': o.prepare = true; break;
      case '--resume': o.resume = next(); break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`unknown arg: ${a}`);
    }
  }
  return o;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e) { stderr(`my-runner: ${e.message}`); stderr(HELP); process.exit(2); }
  if (opts.help) { console.log(HELP); process.exit(0); }

  const MY_RUNNER_HOME = process.env.MY_RUNNER_HOME || path.join(os.homedir(), '.my-runner');
  try { fs.mkdirSync(MY_RUNNER_HOME, { recursive: true }); } catch {}
  
  const defaultFilePath = path.join(MY_RUNNER_HOME, 'default-workflow.txt');

  if (opts.setDefault) {
    fs.writeFileSync(defaultFilePath, opts.setDefault);
    stderr(`my-runner: Global default workflow set to "${opts.setDefault}"`);
    if (!opts.project && !opts.script && !opts.inline) process.exit(0);
    opts.name = opts.setDefault; 
  }

  const sel = [opts.script, opts.name, opts.inline].filter(Boolean);
  if (sel.length === 0) {
    if (fs.existsSync(defaultFilePath)) {
      opts.name = fs.readFileSync(defaultFilePath, 'utf8').trim();
      stderr(`my-runner: Using default workflow → ${opts.name}`);
    } else {
      stderr('my-runner: No workflow specified. Provide exactly one of --script / --name / --inline, or use --set-default NAME');
      process.exit(2);
    }
  } else if (sel.length > 1) {
    stderr('my-runner: Provide exactly one of --script / --name / --inline'); 
    process.exit(2);
  }

  if (!opts.project) { stderr('my-runner: --project DIR is required'); process.exit(2); }
  
  let project;
  try { project = fs.realpathSync(opts.project); }
  catch { stderr(`my-runner: project dir not found: ${opts.project}`); process.exit(2); }

  let src, scriptPath;
  if (opts.script) {
    scriptPath = path.resolve(opts.script);
    try { src = fs.readFileSync(scriptPath, 'utf8'); }
    catch (e) { stderr(`my-runner: cannot read --script ${scriptPath}: ${e.message}`); process.exit(2); }
  } else if (opts.name) {
    scriptPath = resolveWorkflowFile(opts.name, project);
    if (!scriptPath) { stderr(`my-runner: no saved workflow "${opts.name}.js" in project/user dirs`); process.exit(2); }
    src = fs.readFileSync(scriptPath, 'utf8');
  } else {
    scriptPath = `<inline:${opts.name || 'workflow'}>`;
    src = opts.inline;
  }

  let argsVal = null;
  if (opts.args != null) {
    try { argsVal = JSON.parse(opts.args); }
    catch { argsVal = opts.args; }
  }

  let parsed;
  try { parsed = parseWorkflow(src); }
  catch (e) { stderr(`my-runner: ${e.message}`); process.exit(2); }
  const { meta, body } = parsed;

  const snapDir = path.join(MY_RUNNER_HOME, 'runs', mungeProject(project));
  const savedPath = path.join(project, '.my-runner', 'workflows', `${meta.name}.js`);

  if (opts.save) {
    try {
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, src);
      stderr(`my-runner: saved workflow → ${savedPath} (run: --name ${meta.name})`);
    } catch (e) { stderr(`my-runner: WARNING could not save workflow: ${e.message}`); }
  }

  if (opts.prepare) {
    const id = runId();
    const snapPath = path.join(snapDir, `${id}.json`);
    const out = [
      '----- prepared workflow -----',
      `workflow  : ${meta.name}`,
      `status    : prepared (validated, not run)`,
      `scriptPath: ${scriptPath}`,
    ];
    if (opts.save) out.push(`saved     : ${savedPath}`);
    out.push(`result    : null`);
    out.push(`snapshot  : ${snapPath}`);
    out.push(`run now   : my-runner --project '${project}' ` + (opts.save ? `--name ${meta.name}` : opts.script ? `--script ${scriptPath}` : `--name ${meta.name}`));
    process.stdout.write(out.join('\n') + '\n');
    process.exit(0);
  }

  let auth, client, Anthropic;
  try {
    Anthropic = await loadAnthropic();
    auth = await resolveAuth();
    client = makeClient(Anthropic, auth);
    stderr(`my-runner: auth mode=${auth.mode}; verifying token with a ${PING_MODEL} ping…`);
    try {
      await authPing(client, auth);
    } catch (e) {
      if (e.message === 'RETRY_AUTH') {
        auth = e.newAuth;
        client = makeClient(Anthropic, auth);
        await authPing(client, auth, false);
      } else { throw e; }
    }
    stderr('my-runner: auth OK (token accepted).');
  } catch (e) {
    stderr(`my-runner: AUTH FAILED — ${e.message}`);
    process.exit(1);
  }

  if (opts.resume && !/^wf_[a-z0-9-]{6,}$/.test(opts.resume)) {
    stderr('my-runner: --resume must be a run id like wf_xxxxxxxxxxxx'); process.exit(2);
  }
  const id = opts.resume || runId();
  const journalPath = path.join(snapDir, `${id}.journal.jsonl`);
  let resumeMap = null;
  if (opts.resume) {
    resumeMap = new Map();
    try {
      for (const ln of fs.readFileSync(journalPath, 'utf8').split('\n')) {
        if (!ln) continue;
        try { const r = JSON.parse(ln); if (r && r.key) resumeMap.set(r.key, r.result); } catch {}
      }
      stderr(`my-runner: resume ${id} — loaded ${resumeMap.size} cached agent result(s)`);
    } catch (e) {
      stderr(`my-runner: --resume ${id}: no journal at ${journalPath} (${e.code || e.message}); running fresh with this id`);
    }
  }
  try { fs.mkdirSync(snapDir, { recursive: true }); } catch {}
  const journalAppend = (rec) => { try { fs.appendFileSync(journalPath, JSON.stringify(rec) + '\n'); } catch {} };
  const occ = new Map();

  const abort = new AbortController();
  const usage = { agentCount: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cached: 0 };
  const sem = makeSemaphore(Math.min(16, Math.max(2, os.cpus().length - 2)));

  let timer = null;
  if (opts.timeout && opts.timeout > 0) {
    timer = setTimeout(() => { stderr(`my-runner: timeout ${opts.timeout}s reached — aborting`); abort.abort(); }, opts.timeout * 1000);
  }

  stderr(`my-runner: runId=${id} workflow=${meta.name} model=${opts.model} project=${project}`);
  if (Array.isArray(meta.phases) && meta.phases.length) {
    stderr(`my-runner: phases: ${meta.phases.map((p) => p.title || p).join(' → ')}`);
  }

  const t0 = Date.now();
  let status = 'completed', result = null, errMsg = null;
  try {
    result = await executeWorkflow({
      client, auth, Anthropic, body, project, args: argsVal,
      defaultModel: opts.model, maxTurns: opts.maxTurns, abort, usage, sem, nestDepth: 0,
      journalAppend, resumeMap, occ,
    });
  } catch (e) {
    status = 'failed';
    errMsg = e && e.message ? e.message : String(e);
    stderr(`my-runner: workflow FAILED: ${errMsg}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (abort.signal.aborted && status === 'completed') status = 'failed';
  const durationMs = Date.now() - t0;
  const totalTokens = usage.inputTokens + usage.outputTokens;

  const snapPath = path.join(snapDir, `${id}.json`);
  const snapshot = {
    runId: id,
    workflowName: meta.name,
    status,
    result,
    error: errMsg,
    agentCount: usage.agentCount,
    cachedAgents: usage.cached || 0,
    totalTokens,
    totalToolCalls: usage.toolCalls,
    durationMs,
    scriptPath,
    journalPath,
    timestamp: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(snapPath, JSON.stringify(snapshot, null, 2));
  } catch (e) {
    stderr(`my-runner: WARNING could not write snapshot: ${e.message}`);
  }

  const lines = [
    '----- workflow result -----',
    `runId    : ${id}`,
    `workflow : ${meta.name}`,
    `status   : ${status}`,
    `agents   : ${usage.agentCount}${usage.cached ? ` (${usage.cached} cached)` : ''}   tokens: ${totalTokens}   toolCalls: ${usage.toolCalls}   durationMs: ${durationMs}`,
  ];
  if (errMsg) lines.push(`error    : ${errMsg}`);
  lines.push(`result   : ${pretty(result, 4000)}`);
  lines.push(`snapshot : ${snapPath}`);
  lines.push(`resume   : my-runner --project '${project}' ${opts.script ? `--script ${scriptPath}` : `--name ${meta.name}`} --resume ${id}`);
  process.stdout.write(lines.join('\n') + '\n');

  process.exit(status === 'completed' ? 0 : 1);
}

main().catch((e) => { stderr(`my-runner: FATAL ${e && e.stack ? e.stack : e}`); process.exit(1); });