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
      const system = systemFor(auth, instructions);

      const tools = [BASH_TOOL];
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