import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { apply } from '../index.js';

test('сбой запуска остаётся в журнале и не мешает DSH открыться', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  apply({}, { root, tokenFile: path.join(root, 'нет') });
  assert.match(fs.readFileSync(path.join(root, 'plugin.log'), 'utf8'), /плагин не запустился: ENOENT/);
});
