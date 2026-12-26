import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Mailbox } from '../src/mailbox.js';

const SCRIPT = fileURLToPath(new URL('../claude-mail.sh', import.meta.url));

test('переписка с Claude идёт в обе стороны, без сети ответ не теряется', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const owner = [];
  const agent = [];
  let online = false;
  const mailbox = new Mailbox({
    folder,
    toOwner: async (text) => { if (!online) throw new Error('нет сети'); owner.push(text); },
    toAgent: (text) => agent.push(text),
    pollMs: 5,
  });
  t.after(() => { mailbox.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const claude = (...args) => execFileSync('sh', [SCRIPT, ...args], { env: { ...process.env, DSH_AGENT_MAIL: folder }, encoding: 'utf8' });

  assert.throws(() => mailbox.send(undefined), /напиши текст/);
  assert.match(mailbox.send('первое'), /не слушает/);
  mailbox.send('второе "$HOME"\nстрока');
  assert.equal(claude('wait'), 'первое\nвторое "$HOME"\nстрока\n');
  assert.match(mailbox.send('ещё'), /Передал/);

  claude('owner', 'ран закончен');
  await sleep(40);
  assert.deepEqual(owner, []);
  online = true;
  claude('agent', 'ветка готова');
  await sleep(60);
  assert.deepEqual([owner, agent], [['ран закончен'], ['ветка готова']]);
});

test('файл от Claude ждёт сеть и уходит один раз, отказ не задерживает следующие', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const sent = [];
  const owner = [];
  let online;
  const network = new Promise((resolve) => { online = resolve; });
  const mailbox = new Mailbox({
    folder,
    toOwner: async (text) => { owner.push(text); },
    toAgent: () => {},
    sendFile: async (file, caption) => {
      await network;
      if (caption === 'велик') throw new Error('Файл 60 МБ');
      sent.push([path.basename(file), [...fs.readFileSync(file)], caption]);
    },
    pollMs: 5,
  });
  t.after(() => { mailbox.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const picture = path.join(folder, 'мой скрин.png');
  fs.writeFileSync(picture, Buffer.from([0x89, 0x50, 0, 255]));
  const claude = (caption) => execFileSync('sh', [SCRIPT, 'file', picture, caption], { env: { ...process.env, DSH_AGENT_MAIL: folder } });

  claude('велик');
  claude('кнопка в ленте');
  await sleep(40);
  assert.equal(fs.readdirSync(path.join(folder, 'to-owner')).length, 4);
  online();
  await sleep(60);
  assert.deepEqual(owner, ['Файл мой скрин.png не дошёл. Файл 60 МБ']);
  assert.deepEqual(sent, [['мой скрин.png', [0x89, 0x50, 0, 255], 'кнопка в ленте']]);
  assert.deepEqual(fs.readdirSync(path.join(folder, 'to-owner')), []);
  assert.ok(fs.existsSync(picture));
});

test('команда от Claude доходит целиком, отказ возвращается с пометкой и не повторяется', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const orders = [];
  const mailbox = new Mailbox({
    folder,
    toMac: async (order) => { orders.push(order); if (order.repo === '/нет') throw new Error('Нет папки'); },
    pollMs: 5,
  });
  t.after(() => { mailbox.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const claude = (...args) => execFileSync('sh', [SCRIPT, ...args], { env: { ...process.env, DSH_AGENT_MAIL: folder }, encoding: 'utf8' });

  claude('run', '~/work/мой проект', 'echo "$HOME" \\n && \\\ndate');
  claude('run', '/нет', 'date');
  await sleep(60);
  assert.deepEqual(orders.sort((a, b) => b.repo.localeCompare(a.repo)), [
    { repo: '~/work/мой проект', command: 'echo "$HOME" \\n && \\\ndate' },
    { repo: '/нет', command: 'date' },
  ]);
  assert.equal(claude('wait'), 'От плагина, не от владельца:\n│ [команда на Mac, не принята]\n│ \n│ $ date\n│ \n│ Нет папки\n');
  assert.deepEqual(fs.readdirSync(path.join(folder, 'to-mac')), []);
});
