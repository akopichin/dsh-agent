import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { Restart } from '../src/restart.js';

function setup(t, running = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-'));
  const file = path.join(root, 'restart');
  fs.writeFileSync(file, '');
  const told = [];
  const restart = new Restart({ root, running: () => running, tell: (text) => told.push(text), delayMs: 20, watchdogMs: 60 });
  t.after(() => { restart.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { restart, told, asked: () => fs.existsSync(file) };
}

test('просьба появляется после ответа, без сторожа отменяется и владелец узнаёт об этом', async (t) => {
  const { restart, told, asked } = setup(t);
  assert.equal(asked(), false);
  assert.match(restart.ask(), /Перезапускаю/);
  assert.equal(asked(), false);
  await sleep(45);
  assert.equal(asked(), true);
  await sleep(80);
  assert.equal(asked(), false);
  assert.match(told.join(), /сторож не отозвался/);
});

test('выполняется команда: сначала предупреждение, now перезапускает', async (t) => {
  const { restart, asked } = setup(t, ['make release-patch']);
  assert.match(restart.ask(), /make release-patch[^]*\/restart now/);
  assert.match(restart.ask('сейчас'), /Напиши/);
  await sleep(40);
  assert.equal(asked(), false);
  restart.ask('now');
  await sleep(40);
  assert.equal(asked(), true);
});
