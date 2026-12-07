// Minimal Telegram Bot API client on raw fetch. The base URL is a parameter so tests can use a fake server.
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Only send.js imports this. A send-type method called without it throws.
export const SENDER_KEY = Symbol('v4-sender');
const SEND_LIKE = /^(send|copy|forward)/;

export class TelegramError extends Error {
  // kind: api (definite refusal, request not processed), rate_limit (429 after retries),
  //       server (5xx), timeout, network. The last three are AMBIGUOUS: the request may have been processed.
  constructor(message, { kind, method, code = null, retryAfter = null, description = '' }) {
    super(message);
    this.name = 'TelegramError';
    Object.assign(this, { kind, method, code, retryAfter, description });
  }
  get ambiguous() { return this.kind === 'server' || this.kind === 'timeout' || this.kind === 'network'; }
}

const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.webm': 'video/webm' };

export function createTelegram({
  token, baseUrl = 'https://api.telegram.org', timeoutMs = 60000, max429 = 3,
  sleep = ms => new Promise(r => setTimeout(r, ms)), fetchImpl = globalThis.fetch, log = () => {},
}) {
  if (!token || !/^\d+:/.test(token)) throw new Error('A bot token like 123456:ABC is required');
  const botId = token.split(':')[0];
  const base = String(baseUrl).replace(/\/+$/, '');

  function buildBody(fields, files) {
    if (!files.length) return { body: JSON.stringify(fields), headers: { 'content-type': 'application/json' } };
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined && v !== null) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    for (const f of files) {
      const buf = f.buffer ?? readFileSync(f.path);
      const name = f.filename ?? path.basename(f.path);
      form.append(f.field, new Blob([buf], { type: f.mime ?? MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream' }), name);
    }
    return { body: form, headers: {} };
  }

  async function once(method, fields, files, { signal, timeoutMs: wait = timeoutMs } = {}) {
    const { body, headers } = buildBody(fields, files);
    let res;
    try {
      const limit = AbortSignal.timeout(wait);
      res = await fetchImpl(`${base}/bot${token}/${method}`, { method: 'POST', headers, body, signal: signal ? AbortSignal.any([signal, limit]) : limit });
    } catch (e) {
      const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      throw new TelegramError(`${method}: ${timeout ? 'timeout' : 'network error'}`, { kind: timeout ? 'timeout' : 'network', method });
    }
    let json = null;
    try { json = await res.json(); } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new TelegramError(`${method}: timeout`, { kind: 'timeout', method });
    }
    if (json?.ok) return json.result;
    const code = json?.error_code ?? res.status;
    const description = json?.description ?? '';
    if (code === 429) {
      throw new TelegramError(`${method}: 429 ${description}`, { kind: 'rate_limit', method, code, description, retryAfter: json?.parameters?.retry_after ?? 1 });
    }
    if (code >= 500) throw new TelegramError(`${method}: ${code} ${description}`, { kind: 'server', method, code, description });
    throw new TelegramError(`${method}: ${code} ${description}`, { kind: 'api', method, code, description });
  }

  // 429 means "not processed, wait": wait retry_after and try again (safe for every method).
  async function call(method, fields = {}, files = [], opts = {}) {
    if (SEND_LIKE.test(method) && opts.sender !== SENDER_KEY) throw new Error(`${method} may only be called through send.js`);
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(method, fields, files, opts);
      } catch (e) {
        if (e.kind === 'rate_limit' && attempt < max429) {
          log(`429 on ${method}, waiting ${e.retryAfter}s`);
          await sleep(e.retryAfter * 1000);
          continue;
        }
        throw e;
      }
    }
  }
  return { call, botId };
}
