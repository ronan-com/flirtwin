// All settings come from the environment. No host paths are hard coded.
// State (sqlite file, media, preview checks) lives under ONE data directory
// (V4_DATA_DIR) so it can be a mounted volume.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));

// V4_ENV_FILE picks another file, or "none" to read no file at all (tests and trial runs use that,
// so they can never pick up a real token).
export function loadEnvFile(file, env = process.env) {
  file ??= env.V4_ENV_FILE || path.join(ROOT, '.env');
  if (file === 'none' || !existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(V4_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

// Self-contained: use this folder's own .venv if it exists, else python3.
// In Docker the image sets V4_PREVIEW_PYTHON explicitly.
function defaultPython() {
  const own = path.join(ROOT, '.venv', 'bin', 'python');
  return existsSync(own) ? own : 'python3';
}

const bool = (v, d) => (v === undefined || v === '' ? d : !/^(0|false|no|off)$/i.test(v));

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.V4_DATA_DIR || path.join(ROOT, 'data'));
  const port = env.V4_UPLOAD_PORT === undefined ? 3100 : Number(env.V4_UPLOAD_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('V4_UPLOAD_PORT must be 0 to 65535');
  return {
    dataDir,
    dbFile: path.join(dataDir, 'v4.sqlite'),
    host: env.V4_UPLOAD_HOST || '127.0.0.1',
    port,
    allowedHosts: (env.V4_UPLOAD_ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    shopPort: Number(env.V4_SHOP_PORT || 0), // 0 = the shop page is off
    shopBotToken: env.V4_SHOP_BOT_TOKEN || '', // empty = the shop page opens from the main bot
    uploadToken: env.V4_UPLOAD_TOKEN || '',
    botToken: env.V4_BOT_TOKEN || '',
    maxAccounts: (() => { // Business accounts one bot may serve. 1 = the normal one-account bot.
      const n = env.V4_MAX_ACCOUNTS === undefined || env.V4_MAX_ACCOUNTS === '' ? 1 : Number(env.V4_MAX_ACCOUNTS);
      if (!Number.isInteger(n) || n < 1 || n > 10) throw new Error('V4_MAX_ACCOUNTS must be 1 to 10');
      return n;
    })(),
    apiReadKey: env.V4_API_READ_KEY || '',
    apiWriteKey: env.V4_API_WRITE_KEY || '',
    readOnly: bool(env.V4_READ_ONLY, false),
    telegramBaseUrl: env.V4_TELEGRAM_BASE_URL || 'https://api.telegram.org',
    previewPython: env.V4_PREVIEW_PYTHON || defaultPython(),
    modelBaseUrl: env.V4_MODEL_BASE_URL || 'https://openrouter.ai/api/v1',
    modelApiKey: env.V4_MODEL_API_KEY || '',
    intakeUrl: env.V4_INTAKE_URL || '', // n8n form that fills the personality form; empty = off
    forceStop: bool(env.V4_STOP, false),
    buttonText: env.V4_BUTTON_TEXT || '', // empty = the two built in buttons, picked in the settings
    shopLink: /^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}$/.test(env.V4_SHOP_LINK || '') ? env.V4_SHOP_LINK : '', // bot that opens the shop
    protectContent: bool(env.V4_PROTECT_CONTENT, true),
  };
}
