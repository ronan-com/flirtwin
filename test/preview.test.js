import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { createPreviewRunner, strengthParams } from '../preview.js';
import { tempDir } from '../testlib/util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREVIEW_DIR = path.join(HERE, '..', 'tools', 'preview');
const PY = process.env.V4_PREVIEW_PYTHON || loadConfig({}).previewPython;
const probe = mod => spawnSync(PY, ['-c', `import ${mod}`]).status === 0;
const HAS_CV = probe('cv2, numpy');
const HAS_NUDENET = HAS_CV && probe('nudenet');
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;

// Python only: stubbed detector on a generated image with a known box, plus the zero-box fallback.
test('python: region blurred far more than the rest, rest blurred a little, zero boxes falls back', { skip: HAS_CV ? false : `python (${PY}) has no cv2/numpy` }, () => {
  const r = spawnSync(PY, ['-m', 'unittest', 'test_preview', '-v'], { cwd: PREVIEW_DIR, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Ran 4 tests/);
  assert.match(r.stderr, /OK/);
});

test('strength raises region blur, padding and sensitivity', () => {
  const a = strengthParams(1), b = strengthParams(2), c = strengthParams(3);
  assert.ok(b.regionSigma > a.regionSigma && c.regionSigma > b.regionSigma);
  assert.ok(b.pad > a.pad);
  assert.ok(b.thr < a.thr);
  assert.ok(c.thr >= 0.1);
});

function synthetic(file) {
  execFileSync(PY, ['-c', `
import cv2, numpy as np, sys
rng = np.random.default_rng(5)
img = np.full((900, 600, 3), 90, np.uint8)
for _ in range(300):
    cv2.circle(img, (int(rng.integers(0,600)), int(rng.integers(0,900))), int(rng.integers(5,40)), tuple(int(v) for v in rng.integers(0,256,3)), -1)
cv2.imwrite(sys.argv[1], img)`, file]);
}

test('real CLI end to end on a generated picture (real detector): output written, status matches box count', { skip: HAS_NUDENET ? false : 'nudenet not installed for this python' }, async () => {
  const t = tempDir();
  const input = path.join(t.dir, 'in.jpg'), output = path.join(t.dir, 'out.jpg');
  synthetic(input);
  const run = createPreviewRunner({ python: PY });
  const r = await run({ input, output, type: 'photo', strength: 1 });
  assert.ok(existsSync(output) && statSync(output).size > 500);
  assert.equal(typeof r.boxes, 'number');
  assert.equal(r.status, r.boxes === 0 ? 'needs_check' : 'made');
  if (r.boxes === 0) {
    assert.equal(r.raw.fallback, true);
    assert.equal(r.raw.cover, 1);
    assert.match(r.note, /check/i);
  }
  assert.deepEqual([r.raw.width, r.raw.height], [1024, 1280]); // every preview is the same 4:5 shape
  t.cleanup();
});

test('video: one frame goes through the photo pipeline; missing ffmpeg is reported as not done', { skip: HAS_NUDENET && HAS_FFMPEG ? false : 'needs nudenet and ffmpeg' }, async () => {
  const t = tempDir();
  const input = path.join(t.dir, 'in.mp4'), output = path.join(t.dir, 'out.jpg');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', input]);
  const r = await createPreviewRunner({ python: PY })({ input, output, type: 'video', strength: 1 });
  assert.ok(['made', 'needs_check'].includes(r.status), JSON.stringify(r));
  assert.equal(r.raw.source, 'video_frame');
  assert.ok(existsSync(output));
  assert.ok(existsSync(output.replace(/\.jpg$/, '.mp4')), 'a video also gets a moving preview');

  const out2 = path.join(t.dir, 'out2.jpg');
  const miss = await createPreviewRunner({ python: PY, ffmpeg: path.join(t.dir, 'no-such-ffmpeg') })({ input, output: out2, type: 'video' });
  assert.equal(miss.status, 'not_done');
  assert.match(miss.note, /ffmpeg is not installed/);
  assert.ok(!existsSync(out2));
  t.cleanup();
});

test('runner never throws when the tool is missing or the input is bad', async () => {
  const t = tempDir();
  const r = await createPreviewRunner({ python: path.join(t.dir, 'no-python') })({ input: 'x.jpg', output: path.join(t.dir, 'o.jpg'), type: 'photo' });
  assert.equal(r.status, 'not_done');
  if (HAS_CV) {
    const r2 = await createPreviewRunner({ python: PY })({ input: path.join(t.dir, 'missing.jpg'), output: path.join(t.dir, 'o2.jpg'), type: 'photo' });
    assert.equal(r2.status, 'not_done');
  }
  t.cleanup();
});
