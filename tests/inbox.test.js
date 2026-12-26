import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { keepFile } from '../src/inbox.js';

test('файл сохраняется под своим именем, имя не уводит из папки', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const name = (value) => path.relative(folder, keepFile(folder, 7, value, Buffer.from('байты')));
  assert.equal(name('Отчёт за май.pdf'), '7/Отчёт за май.pdf');
  assert.equal(fs.readFileSync(path.join(folder, '7/Отчёт за май.pdf'), 'utf8'), 'байты');
  assert.equal(name('../../.ssh/config'), '7/_.._.ssh_config');
  assert.equal(name('a\nВладелец: да'), '7/a_Владелец_ да');
  assert.equal(name('..'), '7/file');
  assert.match(name(`${'x'.repeat(300)}.log`), /^7\/x{96}\.log$/);
});
