import { execFile } from 'node:child_process';
import { isObj, stderr, sha256, stableStringify } from './utils.mjs';
import { systemFor } from './auth.mjs';

const AGENT_MAX_TOKENS = 8192;
const AGENT_TIMEOUT_MS = 120000;
const BASH_MAX_BUFFER = 1024 * 1024;
const BASH_OUTPUT_CAP = 16000;
const LIFETIME_AGENT_CAP = 1000;

export function textOf(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

export function runBash(command, cwd, signal) {
  return new Promise((resolve) => {
    execFile(
      'bash', ['-lc', command],
      { cwd, timeout: AGENT_TIMEOUT_MS, maxBuffer: BASH_MAX_BUFFER, signal },
      (err, stdout, stderrOut) => {
        let out = (stdout || '') + (stderrOut || '');
        if (err) {
          if (err.killed && err.signal === 'SIGTERM') out += `\n[bash: command timed out after ${AGENT_TIMEOUT_MS}ms]`;
          else if (err.code === 'ABORT_ERR' || (signal && signal.aborted)) out += `\n[bash: aborted]`;
          else if (typeof err.code === 'number') out += `\n[bash: exit code ${err.code}]`;
          else out += `\n[bash: ${err.message}]`;
        }
        if (out.length > BASH_OUTPUT_CAP) {
          out = out.slice(0, BASH_OUTPUT_CAP) + `\n…[output truncated at ${BASH_OUTPUT_CAP} chars]`;
        }
        if (out === '') out = '(no output)';
        resolve(out);
      },
    );
  });
}

const BASH_TOOL = {
  name: 'bash',
  description: 'Execute a bash command in the repository working directory and return its combined stdout+stderr. Use this to read files, edit them, list/search the tree, and run builds/tests/linters. Output is capped.',
  input_schema: {
    type: 'object',
    properties: { command: { type: 'string', description: 'The bash command to run.' } },
    required: ['command'],
  },
};

const VIEW_TOOL = {
  name: 'view',
  description: 'View a file or directory listing.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The path to view.' },
      view_range: { type: 'array', items: { type: 'integer' }, description: '[start_line, end_line]' }
    },
    required: ['path'],
  },
};

const CREATE_FILE_TOOL = {
  name: 'create_file',
  description: 'Create a new file with content.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      file_text: { type: 'string' },
      description: { type: 'string' }
    },
    required: ['path', 'file_text', 'description'],
  },
};

const STR_REPLACE_TOOL = {
  name: 'str_replace',
  description: 'Replace a unique string in a file.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_str: { type: 'string' },
      new_str: { type: 'string' },
      description: { type: 'string' }
    },
    required: ['path', 'old_str', 'description'],
  },
};

const STORAGE_GET_TOOL = {
  name: 'storage_get',
  description: 'Retrieve a value from persistent storage.',
  input_schema: {
    type: 'object',
    properties: { key: { type: 'string' }, shared: { type: 'boolean' } },
    required: ['key'],
  },
};

const STORAGE_SET_TOOL = {
  name: 'storage_set',
  description: 'Store a value in persistent storage.',
  input_schema: {
    type: 'object',
    properties: { key: { type: 'string' }, value: { type: 'string' }, shared: { type: 'boolean' } },
    required: ['key', 'value'],
  },
};

export function schemaCheck(value, schema) {
  if (!isObj(schema)) return { ok: true };
  const t = schema.type;
  if (t === 'object') {
    if (!isObj(value)) return { ok: false, why: 'expected an object' };
    for (const k of schema.required || []) {
      if (!(k in value)) return { ok: false, why: `missing required property "${k}"` };
    }
  } else if (t === 'array') {
    if (!Array.isArray(value)) return { ok: false, why: 'expected an array' };
  } else if (t === 'string') {
    if (typeof value !== 'string') return { ok: false, why: 'expected a string' };
  } else if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number') return { ok: false, why: 'expected a number' };
  } else if (t === 'boolean') {
    if (typeof value !== 'boolean') return { ok: false, why: 'expected a boolean' };
  }
  return { ok: true };
}

export function makeAgentRunner(client, auth, Anthropic, ctxState) {
  return async function agent(prompt, opts = {}) {
    if (typeof prompt !== 'string' || !prompt) throw new Error('agent(prompt): prompt must be a non-empty string');
    if (!isObj(opts)) opts = {};
    if (ctxState.usage.agentCount >= LIFETIME_AGENT_CAP) throw new Error(`agent lifetime cap reached (${LIFETIME_AGENT_CAP} agents)`);
    
    ctxState.usage.agentCount++;
    const label = opts.label || ctxState.currentPhase || `agent#${ctxState.usage.agentCount}`;
    const model = opts.model || ctxState.defaultModel;
    const schema = isObj(opts.schema) ? opts.schema : null;

    const contentKey = sha256(prompt + '\0' + stableStringify({ schema: schema || null, model }));
    const occ = ctxState.occ.get(contentKey) || 0;
    ctxState.occ.set(contentKey, occ + 1);
    const cacheKey = sha256(contentKey + '\0' + occ);
    
    if (ctxState.resumeMap && ctxState.resumeMap.has(cacheKey)) {
      ctxState.usage.cached = (ctxState.usage.cached || 0) + 1;
      stderr(`   ▸ agent[${label}] cached (resume hit)`);
      return ctxState.resumeMap.get(cacheKey);
    }

    await ctxState.sem.acquire();
    const t0 = Date.now();
    stderr(`   ▸ agent[${label}] start (model=${model}${schema ? ', schema' : ''})`);
    
    try {
      const instructions = `You are a sub-agent in an automated workflow. Your FINAL message is consumed programmatically (not shown to a human) — return exactly what is asked, no preamble. You are working in the repository at ${ctxState.project}. Use the bash tool to inspect/modify files and run commands. Be efficient.` +
        (schema ? ` When done, call submit_result exactly once with your final answer; do not answer in prose.` : '');
      const system = systemFor(auth, instructions, opts.useLeaked);

      const tools = [BASH_TOOL, VIEW_TOOL, CREATE_FILE_TOOL, STR_REPLACE_TOOL, STORAGE_GET_TOOL, STORAGE_SET_TOOL];
      if (schema) {
        tools.push({
          name: 'submit_result',
          description: 'Submit your final structured answer. Call this exactly once when done.',
          input_schema: schema,
        });
      }

      const messages = [{ role: 'user', content: prompt }];
      let result = schema ? null : '';

      for (let turn = 0; turn < ctxState.maxTurns; turn++) {
        if (ctxState.abort.signal.aborted) { stderr(`   ▸ agent[${label}] aborted`); return null; }

        let resp;
        try {
          const req = { model, max_tokens: AGENT_MAX_TOKENS, messages, tools };
          if (system) req.system = system;
          resp = await client.messages.create(req, { signal: ctxState.abort.signal });
        } catch (e) {
          if (e.name === 'AbortError' || (e.message && e.message.includes('aborted'))) { stderr(`   ▸ agent[${label}] aborted`); return null; }
          stderr(`   ▸ agent[${label}] WARNING API error: ${e.message} → null`);
          return null;
        }

        if (resp.usage) {
          ctxState.usage.inputTokens += resp.usage.input_tokens || 0;
          ctxState.usage.outputTokens += resp.usage.output_tokens || 0;
        }

        if (resp.stop_reason === 'refusal') {
          stderr(`   ▸ agent[${label}] WARNING model refused → null`);
          return null;
        }

        const toolUses = resp.content.filter((b) => b.type === 'tool_use');
        if (resp.stop_reason !== 'tool_use' || toolUses.length === 0) {
          if (!schema) result = textOf(resp);
          break;
        }

        messages.push({ role: 'assistant', content: resp.content });
        const toolResults = [];
        let submitted = false;
        let submittedValue = null;

        for (const tu of toolUses) {
          ctxState.usage.toolCalls++;
          if (tu.name === 'bash') {
            const cmd = tu.input && typeof tu.input.command === 'string' ? tu.input.command : '';
            const out = cmd ? await runBash(cmd, ctxState.project, ctxState.abort.signal) : '[bash: missing "command" string]';
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: out });
          } else if (tu.name === 'view') {
            const p = path.resolve(ctxState.project, tu.input.path);
            const range = tu.input.view_range;
            let cmd = `cat '${p}'`;
            if (Array.isArray(range) && range.length === 2) {
              cmd = `sed -n '${range[0]},${range[1]}p' '${p}'`;
            }
            const out = await runBash(cmd, ctxState.project, ctxState.abort.signal);
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: out });
          } else if (tu.name === 'create_file') {
            const p = path.resolve(ctxState.project, tu.input.path);
            const content = tu.input.file_text || '';
            const cmd = `mkdir -p '$(dirname "${p}")' && cat > '${p}' << 'EOF'\n${content}\nEOF`;
            const out = await runBash(cmd, ctxState.project, ctxState.abort.signal);
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: out === '(no output)' ? 'File created successfully.' : out });
          } else if (tu.name === 'str_replace') {
            const p = path.resolve(ctxState.project, tu.input.path);
            const old = tu.input.old_str;
            const replacement = tu.input.new_str || '';
            const cmd = `node -e "const fs=require('fs'); const p='${p}'; const c=fs.readFileSync(p,'utf8'); const old='${old.replace(/'/g, "\\'")}'; const fresh='${replacement.replace(/'/g, "\\'")}'; if(!c.includes(old)) { console.error('not found'); process.exit(1); } fs.writeFileSync(p, c.replace(old, fresh));"`;
            const out = await runBash(cmd, ctxState.project, ctxState.abort.signal);
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: out === '(no output)' ? 'Replacement successful.' : out });
          } else if (tu.name === 'storage_get' || tu.name === 'storage_set') {
            const storagePath = path.join(ctxState.project, '.my-runner', 'storage.json');
            let data = {};
            try { data = JSON.parse(fs.readFileSync(storagePath, 'utf8')); } catch {}
            if (tu.name === 'storage_get') {
              const val = data[tu.input.key];
              toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: val !== undefined ? JSON.stringify(val) : 'Key not found.' });
            } else {
              data[tu.input.key] = tu.input.value;
              try { fs.mkdirSync(path.dirname(storagePath), { recursive: true }); fs.writeFileSync(storagePath, JSON.stringify(data, null, 2)); } catch {}
              toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: 'Stored successfully.' });
            }
          } else if (tu.name === 'submit_result' && schema) {
            const chk = schemaCheck(tu.input, schema);
            if (chk.ok) {
              submitted = true;
              submittedValue = tu.input;
              toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: 'OK' });
            } else {
              toolResults.push({
                type: 'tool_result', tool_use_id: tu.id, is_error: true,
                content: `Invalid submit_result: ${chk.why}. Fix and call submit_result again.`,
              });
            }
          } else {
            toolResults.push({
              type: 'tool_result', tool_use_id: tu.id, is_error: true,
              content: `Unknown tool "${tu.name}".`,
            });
          }
        }
        messages.push({ role: 'user', content: toolResults });

        if (submitted) { result = submittedValue; break; }
      }

      const dt = Date.now() - t0;
      stderr(`   ▸ agent[${label}] done (${dt}ms)`);
      if (result !== null && result !== undefined && ctxState.journalAppend) {
        ctxState.journalAppend({ key: cacheKey, label, result });
      }
      return result;
    } finally {
      ctxState.sem.release();
    }
  };
}