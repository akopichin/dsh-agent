import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Memory } from '../src/memory.js';

function setup(t) {
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'memory-')), 'memory');
  t.after(() => fs.rmSync(path.dirname(folder), { recursive: true, force: true }));
  return { folder, memory: new Memory({ folder, now: () => new Date(2026, 11, 25, 12) }) };
}

test('факт переживает перезапуск, забытый исчезает', (t) => {
  const { folder, memory } = setup(t);
  assert.equal(memory.list(), 'Пока ничего не запомнено.');
  assert.equal(memory.forTask(), '');
  memory.remember('Коммиты\nна русском');
  assert.match(memory.remember('Коммиты на русском'), /уже записано/);
  memory.remember('Релизы делает владелец');
  const again = new Memory({ folder });
  assert.equal(again.list(), '1: Коммиты на русском (2026-12-25)\n2: Релизы делает владелец (2026-12-25)');
  assert.match(again.forTask(), /просил помнить[^]*1: Коммиты/);
  again.forget('1');
  assert.equal(memory.list(), '2: Релизы делает владелец (2026-12-25)');
});

test('файл владельца виден, чужое не удаляется', (t) => {
  const { folder, memory } = setup(t);
  fs.writeFileSync(path.join(folder, 'о себе.md'), 'Живу в UTC+3\n');
  fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
  fs.writeFileSync(path.join(folder, '..', 'state.md'), 'x');
  assert.equal(memory.list(), 'о себе: Живу в UTC+3');
  assert.throws(() => memory.forget('../state'), /нет/);
  memory.forget('о себе');
  assert.equal(memory.list(), 'Пока ничего не запомнено.');
});

test('пустое, длинное и лишнее не принимается', (t) => {
  const { memory } = setup(t);
  assert.throws(() => memory.remember('  '), /Нечего/);
  assert.throws(() => memory.remember('я'.repeat(501)), /длиннее/);
  for (let count = 0; count < 19; count += 1) memory.remember(`${count}`.padEnd(500, 'я'));
  assert.throws(() => memory.remember('я'.repeat(500)), /заполнена/);
});
