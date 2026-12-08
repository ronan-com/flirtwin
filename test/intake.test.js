import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { makeEnv } from '../testlib/util.js';
import { createUploadServer } from '../upload-server.js';
import { createStore } from '../templates.js';
import '../public/intake-page.js';

const TOKEN = 'test-token-123';
const REPORT = 'AMY - PERSONALITY FORM\n\nFILLED (2 of 3). Check.\n\nWhat is your favourite colour?\nGreen 💚\n[from her details]\n\nWhat is your phone number?\n12345\n[from her details]\n\n\nSTILL NEED TO ASK HER (1)\n- Pets?\n';
let env, app, base, flow, seen = '', state = 'success', slug;

before(async () => {
  flow = http.createServer(async (req, res) => {
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seen = Buffer.concat(chunks).toString('utf8');
      return res.end(JSON.stringify({ formWaitingUrl: 'https://elsewhere.invalid/form-waiting/7?signature=abc' }));
    }
    if (req.url.includes('n8n-execution-status')) return res.end(state);
    const file = [{ data: Buffer.from(REPORT).toString('latin1'), fileName: 'amy-form.txt', type: 'text/plain' }];
    res.end(`<script>const binaries = "${encodeURIComponent(JSON.stringify(file))}"\n ? 1 : []</script>`);
  });
  await new Promise(r => flow.listen(0, '127.0.0.1', r));
  env = makeEnv(null);
  const store = createStore(env.db, { mediaCreator: () => null });
  slug = store.createCreator({ name: 'Amy', template: 'gold', who: "dashboard" }).creator;
  app = createUploadServer({ media: env.media, store, runPreview: async () => ({}), token: TOKEN, tmpDir: path.join(env.dir, 'tmp'), port: 0,
    intake: { url: `http://127.0.0.1:${flow.address().port}/form/x`, pollMs: 10 } });
  base = `http://127.0.0.1:${(await app.listen()).port}`;
});
after(async () => { await app.close(); flow.close(); env.cleanup(); });

const call = (init = {}) => fetch(`${base}/api/creators/${slug}/intake`, { ...init, headers: { 'x-v4-token': TOKEN } });
const form = extra => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ name: 'Amy', details: 'likes green', ...extra })) f.append(k, v);
  return f;
};
const finished = async () => {
  for (let i = 0; i < 100; i++) {
    const d = await (await call()).json();
    if (d.status !== 'running') return d;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('never finished');
};

test('consent is required and nothing reaches the workflow without it', async () => {
  assert.equal((await call({ method: 'POST', body: form() })).status, 400);
  assert.equal(seen, '');
});

test('the details go in and the text file comes back', async () => {
  const f = form({ consent: 'yes', extras: 'pasted bio' });
  f.append('photos', new Blob(['x'], { type: 'image/png' }), 'a.png');
  assert.equal((await call({ method: 'POST', body: f })).status, 202);
  const d = await finished();
  assert.equal(d.status, 'done');
  assert.equal(d.report, REPORT);
  for (const s of ['name="field-3"; filename="extras.txt"', 'pasted bio', 'name="field-0"', 'name="field-2"', 'name="field-4"; filename="a.png"', 'Yes, she is 18+ and agreed']) assert.ok(seen.includes(s), s);
});

test('a failed run says so and keeps the last result', async () => {
  state = 'error';
  await call({ method: 'POST', body: form({ consent: 'yes' }) });
  const d = await finished();
  assert.equal(d.status, 'error');
  assert.match(d.error, /Stopped, nothing saved/);
  assert.equal(d.report, REPORT);
});

test('the voice text has the answers and no contact details', () => {
  assert.equal(globalThis.voiceFromReport(REPORT, 6000), 'What is your favourite colour?\nGreen 💚');
  assert.equal(globalThis.voiceFromReport(REPORT, 5), '');
});
