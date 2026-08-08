import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stderr } from './utils.mjs';

export const PING_MODEL = 'claude-haiku-4-5-20251001';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_BETA = 'oauth-2025-04-20';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const CRED_FILE = path.join(os.homedir(), '.claude', '.credentials.json');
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

// Where the credentials we last read came from, so a refresh is written back to
// that same store rather than to a stale copy the CLI never reads.
let credSource = null;

const IS_MACOS = process.platform === 'darwin';

function readKeychainCreds() {
  if (!IS_MACOS) return null;
  const acct = os.userInfo().username;
  // Prefer the entry keyed to this user; fall back to a service-only lookup.
  for (const sel of [['-a', acct], []]) {
    try {
      const raw = execFileSync(
        'security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, ...sel, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (raw) return { raw, acct };
    } catch {}
  }
  return null;
}

function writeKeychainCreds(acct, body) {
  // `security` takes the secret on argv (no stdin form), so it is briefly
  // visible in `ps` to other local users — the same tradeoff Claude Code makes.
  execFileSync(
    'security',
    ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', acct, '-w', body],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
}

function readCreds() {
  // Claude Code keeps OAuth in the macOS Keychain on darwin and in
  // ~/.claude/.credentials.json on Linux/WSL. On darwin the file is never
  // written, so reading it first yields whatever snapshot was left behind —
  // typically expired, with a refresh token that has since been rotated away.
  // Try the platform's real store first, then fall back to the other one.
  const kc = readKeychainCreds();
  if (kc) {
    try {
      const json = JSON.parse(kc.raw);
      credSource = { kind: 'keychain', acct: kc.acct };
      return json;
    } catch {
      throw new Error(`macOS Keychain item "${KEYCHAIN_SERVICE}" is not valid JSON — re-login with \`/login\`.`);
    }
  }

  let raw;
  try { raw = fs.readFileSync(CRED_FILE, 'utf8'); }
  catch (e) {
    const where = IS_MACOS
      ? `no usable "${KEYCHAIN_SERVICE}" item in the macOS Keychain, and cannot read ${CRED_FILE}`
      : `cannot read ${CRED_FILE}`;
    throw new Error(`${where} (${e.code || e.message}). Log in with \`/login\`, or set ANTHROPIC_API_KEY.`);
  }
  try {
    const json = JSON.parse(raw);
    credSource = { kind: 'file' };
    return json;
  } catch {
    throw new Error(`${CRED_FILE} is not valid JSON — re-login with \`/login\`.`);
  }
}

function writeCreds(json) {
  const body = JSON.stringify(json, null, 2);
  if (credSource && credSource.kind === 'keychain') {
    writeKeychainCreds(credSource.acct, body);
    return;
  }
  fs.writeFileSync(CRED_FILE, body, { mode: 0o600 });
  try { fs.chmodSync(CRED_FILE, 0o600); } catch {}
}

export async function resolveAuth(forceRefresh = false) {
  if (process.env.ANTHROPIC_API_KEY) {
    return { mode: 'apiKey', token: process.env.ANTHROPIC_API_KEY, betas: [] };
  }

  const json = readCreds();
  const oauth = json.claudeAiOauth;
  if (!oauth || !oauth.accessToken) {
    throw new Error(`${credSource.kind} credentials have no claudeAiOauth.accessToken — not logged in. Run \`/login\`, or set ANTHROPIC_API_KEY.`);
  }

  let accessToken = oauth.accessToken;
  const hasExpiry = typeof oauth.expiresAt === 'number';
  const hardExpired = hasExpiry && Date.now() >= oauth.expiresAt;
  const nearExpiry = hasExpiry && Date.now() >= oauth.expiresAt - 60000;
  const needRefresh = forceRefresh || nearExpiry;

  if (needRefresh) {
    if (!oauth.refreshToken) {
      throw new Error(`access token is ${forceRefresh ? 'rejected' : 'expired'} and the ${credSource.kind} credentials carry no refreshToken — run \`/login\`.`);
    }
    stderr(`my-runner: OAuth token ${forceRefresh ? 'rejected' : 'near expiry'} — refreshing (source: ${credSource.kind})…`);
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

      const fresh = readCreds();
      fresh.claudeAiOauth = {
        ...fresh.claudeAiOauth,
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token || fresh.claudeAiOauth.refreshToken,
        expiresAt: Date.now() + (tok.expires_in || 0) * 1000,
      };
      writeCreds(fresh);
      accessToken = tok.access_token;
      stderr('my-runner: token refreshed OK.');
    } catch (e) {
      // Only the "expiring within 60s but still valid" case can carry on with
      // the token we hold. Otherwise it is known-dead, and returning it just
      // buys a second 401 and an opaque RETRY_AUTH failure downstream.
      if (forceRefresh || hardExpired) {
        throw new Error(`OAuth refresh failed (${e.message}). The refresh token in the ${credSource.kind} store is stale — run \`/login\` to re-authenticate.`);
      }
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

export async function authPing(client, auth, allowRefresh = true) {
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
    // Only offer a retry on the first attempt; a 401 on the freshly refreshed
    // token is a real failure, not another round of RETRY_AUTH.
    if (allowRefresh && auth.mode === 'oauth' && (e.status === 401 || e.message?.includes('unauthorized'))) {
      stderr('my-runner: OAuth token rejected (401) — attempting force refresh…');
      const newAuth = await resolveAuth(true);
      const err = new Error('RETRY_AUTH');
      err.newAuth = newAuth;
      throw err;
    }
    if (auth.mode === 'oauth' && e.status === 401) {
      throw new Error(`token still rejected (401) after refresh — run \`/login\` to re-authenticate.`);
    }
    throw e;
  }
}