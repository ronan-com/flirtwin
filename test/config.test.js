import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { loadConfig, loadEnvFile, ROOT } from '../config.js';
import { tempDir } from '../testlib/util.js';

test('defaults: loopback bind, data under the v4 folder, one data directory', () => {
  const c = loadConfig({});
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 3100);
  assert.equal(c.dataDir, path.join(ROOT, 'data'));
  assert.equal(c.dbFile, path.join(c.dataDir, 'v4.sqlite'));
  assert.equal(c.telegramBaseUrl, 'https://api.telegram.org');
  assert.equal(c.buttonText, '');
  assert.equal(c.shopLink, '');
  assert.equal(c.protectContent, true);
});

test('everything can be set from the environment', () => {
  const c = loadConfig({ V4_DATA_DIR: '/data', V4_UPLOAD_HOST: '0.0.0.0', V4_UPLOAD_PORT: '8080', V4_UPLOAD_ALLOWED_HOSTS: 'Box.local, nas', V4_UPLOAD_TOKEN: 'secret123', V4_BOT_TOKEN: '1:a', V4_TELEGRAM_BASE_URL: 'http://fake', V4_PREVIEW_PYTHON: 'py', V4_BUTTON_TEXT: 'Go {stars}', V4_PROTECT_CONTENT: 'false' });
  assert.deepEqual([c.dataDir, c.dbFile, c.host, c.port], ['/data', '/data/v4.sqlite', '0.0.0.0', 8080]);
  assert.deepEqual(c.allowedHosts, ['box.local', 'nas']);
  assert.deepEqual([c.uploadToken, c.botToken, c.telegramBaseUrl, c.previewPython, c.buttonText, c.protectContent], ['secret123', '1:a', 'http://fake', 'py', 'Go {stars}', false]);
  assert.throws(() => loadConfig({ V4_UPLOAD_PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ V4_UPLOAD_PORT: '70000' }), /PORT/);
});

test('.env file fills only missing values', () => {
  const t = tempDir();
  const f = path.join(t.dir, '.env');
  writeFileSync(f, "V4_UPLOAD_TOKEN='abc12345'\nV4_UPLOAD_PORT=4000\nOTHER=1\n");
  const env = { V4_UPLOAD_PORT: '5000' };
  loadEnvFile(f, env);
  assert.deepEqual(env, { V4_UPLOAD_PORT: '5000', V4_UPLOAD_TOKEN: 'abc12345' });
  t.cleanup();
});
