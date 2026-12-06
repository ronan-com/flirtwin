// Runs the preview maker over up to N photos in a folder and writes the results for the owner to look at later.
// Usage: node tools/preview-check.js <input folder> [max files, default 10]
// Output goes to <data dir>/preview-check/. Prints a table of box count, covered fraction and seconds only.
import { readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, loadEnvFile } from '../config.js';
import { createPreviewRunner } from '../preview.js';

loadEnvFile();
const cfg = loadConfig();
const [dir, maxArg] = process.argv.slice(2);
if (!dir) { console.error('Usage: node tools/preview-check.js <input folder> [max files]'); process.exit(2); }
const max = Number(maxArg) || 10;
const outDir = path.join(cfg.dataDir, 'preview-check');
mkdirSync(outDir, { recursive: true });
const files = readdirSync(dir).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort().slice(0, max);
const run = createPreviewRunner({ python: cfg.previewPython });
const rows = [];
for (const f of files) {
  const t0 = Date.now();
  const r = await run({ input: path.join(dir, f), output: path.join(outDir, f.replace(/\.\w+$/, '') + '.jpg'), type: 'photo' });
  rows.push({ file: f, status: r.status, boxes: r.boxes ?? null, cover: r.cover ?? null, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)) });
}
writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(rows, null, 2));
console.log('file\tstatus\tboxes\tcover\tseconds');
for (const r of rows) console.log([r.file, r.status, r.boxes, r.cover, r.seconds].join('\t'));
console.log(`outputs: ${outDir}`);
