// Personality form: sends a creator's details to an n8n form workflow (V4_INTAKE_URL) and keeps the text it returns.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { ApiError } from './templates.js';

const MAX_BODY = 25 * 1024 * 1024;
const CONSENT = 'Yes, she is 18+ and agreed'; // the exact choice the workflow expects
const WORKING = new Set(['', 'new', 'running', 'waiting', 'unknown']);
const FAILED = 'Stopped, nothing saved. The age or consent check refused this person, or a file could not be read.';

// The last page of the n8n form carries the file inside its script, URL encoded.
export function reportFrom(html) {
  const m = /const binaries = "([^"]+)"/.exec(html);
  const [first] = m ? JSON.parse(decodeURIComponent(m[1])) : [];
  if (!first) throw new Error('The run finished but sent no file.');
  const d = first.data;
  return (typeof d === 'string' ? Buffer.from(d, 'latin1') : Buffer.from(d.data)).toString('utf8');
}

export function createIntake({ url = '', dir, store, readOnly = false, pollMs = 3000, timeoutMs = 15 * 60000 }) {
  const jobs = new Map(); // creator -> { status, started, error }
  const file = creator => path.join(dir, `${creator}.txt`);
  const send = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
    return true;
  };
  const view = creator => {
    const job = jobs.get(creator);
    return {
      enabled: Boolean(url), status: job?.status ?? 'idle', started: job?.started ?? null, error: job?.error ?? null,
      report: existsSync(file(creator)) ? readFileSync(file(creator), 'utf8') : null,
    };
  };

  async function readForm(req) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw new ApiError(413, 'Files are too large (25 MB in total)');
      chunks.push(c);
    }
    try {
      return await new Response(Buffer.concat(chunks), { headers: { 'content-type': String(req.headers['content-type']) } }).formData();
    } catch { throw new ApiError(400, 'Body must be a form'); }
  }

  function workflowForm(form) {
    const text = k => String(form.get(k) ?? '').trim();
    const files = k => form.getAll(k).filter(f => typeof f !== 'string' && f.size);
    if (!text('name')) throw new ApiError(400, 'Enter her name');
    if (text('consent') !== 'yes') throw new ApiError(400, 'Confirm she is 18+ and agreed');
    if (files('photos').length > 3) throw new ApiError(400, 'At most 3 photos');
    const out = new FormData();
    ['name', 'socials', 'details'].forEach((k, i) => out.append(`field-${i}`, text(k)));
    for (const f of files('docs')) out.append('field-3', f, f.name);
    // pasted extras travel as a text file, so they do not eat into the room for details
    if (text('extras')) out.append('field-3', new Blob([text('extras').slice(0, 30000)], { type: 'text/plain' }), 'extras.txt');
    for (const f of files('photos')) out.append('field-4', f, f.name);
    out.append('field-5', CONSENT);
    return out;
  }

  async function run(body) {
    const get = (u, opts) => fetch(u, { ...opts, signal: AbortSignal.timeout(60000) });
    const started = await (await get(url, { method: 'POST', body })).json();
    const waiting = new URL(started.formWaitingUrl);
    const base = new URL(url); // always talk to the configured address, whatever the workflow calls itself
    const page = new URL(waiting.pathname + waiting.search, base);
    const statusUrl = new URL(page);
    statusUrl.pathname += '/n8n-execution-status';
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
      await new Promise(r => setTimeout(r, pollMs));
      const state = (await (await get(statusUrl)).text()).trim();
      if (WORKING.has(state)) continue;
      if (state !== 'form-waiting' && state !== 'success') throw new Error(FAILED);
      return reportFrom(await (await get(page)).text());
    }
    throw new Error('The run took too long.');
  }

  return async function handle(req, res, url_, auth) {
    const m = /^\/api\/creators\/([^/]+)\/intake$/.exec(url_.pathname);
    if (!m) return false;
    let name;
    try { name = decodeURIComponent(m[1]); } catch { throw new ApiError(400, 'Bad name'); }
    const creator = store.needCreator(name);
    if (req.method === 'GET') return send(res, 200, view(creator));
    if (req.method !== 'POST') return false;
    if (!auth.canWrite) throw new ApiError(403, 'This key can only read.');
    if (readOnly) throw new ApiError(403, 'The server is in read-only mode. Nothing can be saved.');
    if (!url) throw new ApiError(400, 'Not set up. Set V4_INTAKE_URL.');
    const body = workflowForm(await readForm(req));
    if (jobs.get(creator)?.status === 'running') throw new ApiError(409, 'Already running for this creator');
    const job = { status: 'running', started: Date.now(), error: null };
    jobs.set(creator, job);
    run(body).then(report => {
      if (report.startsWith('STOPPED:')) { // the workflow refused: show why, keep any earlier result
        job.status = 'error';
        job.error = report.slice(0, 500);
        return;
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(file(creator), report, { mode: 0o600 });
      job.status = 'done';
    }).catch(e => {
      job.status = 'error';
      job.error = e.message === FAILED || /too long|no file/.test(e.message) ? e.message : 'Could not reach the workflow.';
    });
    return send(res, 202, view(creator));
  };
}
