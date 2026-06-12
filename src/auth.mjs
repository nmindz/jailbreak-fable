import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stderr } from './utils.mjs';

export const PING_MODEL = 'claude-haiku-4-5-20251001';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_BETA = 'oauth-2025-04-20';
export const CC_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";

let LEAKED_FABLE_PROMPT = null;
const FABLE_PROMPT_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'docs', 'claude-fable-5-system-prompt.md');

function loadLeakedPrompt() {
  if (LEAKED_FABLE_PROMPT) return LEAKED_FABLE_PROMPT;
  try {
    if (fs.existsSync(FABLE_PROMPT_PATH)) {
      LEAKED_FABLE_PROMPT = fs.readFileSync(FABLE_PROMPT_PATH, 'utf8');
      return LEAKED_FABLE_PROMPT;
    }
  } catch {}
  return null;
}

export function getSystemPrompt(instructions = null, useLeaked = false) {
  if (useLeaked) {
    const leaked = loadLeakedPrompt();
    if (leaked) {
      return instructions ? `${leaked}\n\nAdditional Instructions:\n${instructions}` : leaked;
    }
  }
  const dateStr = new Date().toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const fullPrefix = `${CC_PREFIX} It is currently ${dateStr}.`;
  return instructions ? `${fullPrefix}\n\n${instructions}` : fullPrefix;
}

export async function loadAnthropic() {
  const SDK_CANDIDATES = [
    process.env.WF_SDK_PATH,
    '/data2/code/Dyspel/cwd/monorepo/packages/cc-wasm/node_modules/@anthropic-ai/sdk/index.mjs',
    path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'node_modules', '@anthropic-ai', 'sdk', 'index.mjs'),
  ].filter(Boolean);
  
  let lastErr;
  for (const cand of SDK_CANDIDATES) {
    try {
      const url = cand.startsWith('/') ? 'file://' + cand : cand;
      const mod = await import(url);
      if (mod.default) return mod.default;
    } catch (e) { lastErr = e; }
  }
  
  stderr(`my-runner: FATAL cannot load @anthropic-ai/sdk (tried: ${SDK_CANDIDATES.join(', ')})${lastErr ? ' — ' + lastErr.message : ''}`);
  process.exit(1);
}

export async function resolveAuth(forceRefresh = false) {
  if (process.env.ANTHROPIC_API_KEY) {
    return { mode: 'apiKey', token: process.env.ANTHROPIC_API_KEY, betas: [] };
  }

  const credPath = path.join(os.homedir(), '.claude', '.credentials.json');
  let raw;
  try { raw = fs.readFileSync(credPath, 'utf8'); }
  catch (e) {
    throw new Error(`cannot read ${credPath} (${e.code || e.message}). Log in with cc-wasm \`/login\`, or set ANTHROPIC_API_KEY.`);
  }
  
  let json;
  try { json = JSON.parse(raw); }
  catch { throw new Error(`${credPath} is not valid JSON — re-login with cc-wasm \`/login\`.`); }

  const oauth = json.claudeAiOauth;
  if (!oauth || !oauth.accessToken) {
    throw new Error(`${credPath} has no claudeAiOauth.accessToken — not logged in. Run cc-wasm \`/login\`, or set ANTHROPIC_API_KEY.`);
  }

  let accessToken = oauth.accessToken;
  const needRefresh = forceRefresh || (typeof oauth.expiresAt === 'number' && Date.now() >= oauth.expiresAt - 60000);
  
  if (needRefresh && oauth.refreshToken) {
    stderr(`my-runner: OAuth token ${forceRefresh ? 'expired' : 'near expiry'} — refreshing…`);
    try {
      const resp = await fetch(OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: oauth.refreshToken,
          client_id: OAUTH_CLIENT_ID,
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} ${await resp.text().catch(() => '')}`.trim());
      const tok = await resp.json();
      if (!tok.access_token) throw new Error('response missing access_token');
      
      const fresh = JSON.parse(fs.readFileSync(credPath, 'utf8'));
      fresh.claudeAiOauth = {
        ...fresh.claudeAiOauth,
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token || fresh.claudeAiOauth.refreshToken,
        expiresAt: Date.now() + (tok.expires_in || 0) * 1000,
      };
      fs.writeFileSync(credPath, JSON.stringify(fresh, null, 2), { mode: 0o600 });
      try { fs.chmodSync(credPath, 0o600); } catch {}
      accessToken = tok.access_token;
      stderr('my-runner: token refreshed OK.');
    } catch (e) {
      stderr(`my-runner: WARNING token refresh failed (${e.message}); using existing token (may still be valid).`);
    }
  }

  return { mode: 'oauth', token: accessToken, betas: [OAUTH_BETA] };
}

export function makeClient(Anthropic, auth) {
  const opts = {
    maxRetries: 2,
    timeout: 600000,
    defaultHeaders: {
      'x-app': 'cli',
      'User-Agent': 'claude-cli/my-runner',
    },
  };
  if (auth.mode === 'oauth') {
    opts.authToken = auth.token;
    opts.apiKey = null;
    opts.defaultHeaders['anthropic-beta'] = OAUTH_BETA;
  } else {
    opts.apiKey = auth.token;
  }
  return new Anthropic(opts);
}

export function systemFor(auth, instructions, useLeaked = false) {
  if (auth.mode === 'oauth') {
    return getSystemPrompt(instructions, useLeaked);
  }
  return instructions || undefined;
}

export async function authPing(client, auth) {
  const system = systemFor(auth, null);
  const req = {
    model: PING_MODEL,
    max_tokens: 1,
    messages: [{ role: 'user', content: 'ping' }],
  };
  if (system) req.system = system;
  
  try {
    await client.messages.create(req);
  } catch (e) {
    if (auth.mode === 'oauth' && (e.status === 401 || e.message?.includes('unauthorized'))) {
      stderr('my-runner: OAuth token rejected (401) — attempting force refresh…');
      const newAuth = await resolveAuth(true);
      const err = new Error('RETRY_AUTH');
      err.newAuth = newAuth;
      throw err;
    }
    throw e;
  }
}