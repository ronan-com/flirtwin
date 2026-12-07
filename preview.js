// Runs the Python preview maker for one file and maps the result to a media-library status.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { ROOT } from './config.js';

const SCRIPT = path.join(ROOT, 'tools', 'preview', 'preview.py');

// strength 1 = normal. Redo raises it: bigger region blur, more padding, lower detection threshold.
export function strengthParams(strength = 1) {
  const s = Math.max(1, strength);
  const k = 1 + 0.25 * (s - 1);
  return {
    baseSigma: 3 * k,
    regionSigma: 30 * s,
    pad: Math.min(0.8, 0.22 + 0.1 * (s - 1)),
    thr: Math.max(0.1, 0.18 - 0.04 * (s - 1)),
    soft: 11 * k,
    veil: 18 * k,
    clipSigma: 40 * k,
  };
}

export function createPreviewRunner({ python, ffmpeg, timeoutMs = 180000, width = 720, quality = 85 }) {
  const env = { ...process.env, ...(ffmpeg ? { V4_FFMPEG: ffmpeg } : {}) };
  // Returns { status: 'made'|'needs_check'|'not_done', boxes, cover, note, ... }. Never throws on a tool failure.
  return async function run({ input, output, type, strength = 1 }) {
    const p = strengthParams(strength);
    const args = [SCRIPT, input, output, '--type', type, '--base-sigma', String(p.baseSigma), '--region-sigma', String(p.regionSigma),
      '--pad', String(p.pad), '--thr', String(p.thr), '--width', String(width), '--quality', String(quality),
      '--soft', String(p.soft), '--veil', String(p.veil), '--clip-sigma', String(p.clipSigma)];
    const res = await new Promise(resolve => {
      execFile(python, args, { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    });
    let json = null;
    try { json = JSON.parse(String(res.stdout).trim().split('\n').pop()); } catch { /* not json */ }
    if (json?.error) return { status: 'not_done', note: json.error === 'ffmpeg_missing' ? 'ffmpeg is not installed, video preview not done' : `preview failed: ${json.error}`, raw: json };
    if (res.err || !json || !existsSync(output)) {
      return { status: 'not_done', note: `preview tool failed: ${(res.err?.code ?? res.err?.message ?? 'no output')}`.slice(0, 200), raw: json };
    }
    return {
      status: json.needs_check ? 'needs_check' : 'made',
      boxes: json.boxes, cover: json.cover, seconds: json.seconds, bytes: json.bytes,
      note: json.fallback ? 'No regions found, whole picture heavily blurred. Please check.' : null,
      raw: json,
    };
  };
}

const BUNDLE = path.join(ROOT, 'tools', 'preview', 'bundle.py');

// One card picture or clip for a bundle, from the items' approved previews. Resolves true when the file was made.
export function createBundleRunner({ python, ffmpeg, timeoutMs = 180000 }) {
  const env = { ...process.env, ...(ffmpeg ? { V4_FFMPEG: ffmpeg } : {}) };
  return ({ inputs, output }) => new Promise(resolve => {
    execFile(python, [BUNDLE, output, ...inputs], { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, err => resolve(!err && existsSync(output)));
  });
}
