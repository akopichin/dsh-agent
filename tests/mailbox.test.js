import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ClaudeJournal } from '../src/claude-journal.js';
import { Mailbox } from '../src/mailbox.js';

const SCRIPT = fileURLToPath(new URL('../claude-mail.sh', import.meta.url));

test('переписка с Claude идёт в обе стороны, без сети ответ не теряется', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const owner = [];
  const agent = [];
  const journal = new ClaudeJournal(path.join(folder, 'chat.json'));
  let online = false;
  const mailbox = new Mailbox({
    folder,
    toOwner: async (text) => { if (!online) throw new Error('нет сети'); owner.push(text); },
    toAgent: async (letter) => { agent.push(letter); },
    agents: () => '№3 Codex «релиз»',
    journal,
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
  claude('agent', '3', 'две\nстроки');
  await sleep(60);
  assert.deepEqual([owner, agent], [['ран закончен'], [{ to: 'main', text: 'ветка готова' }, { to: '3', text: 'две\nстроки' }]]);
  assert.equal(claude('agents'), '№3 Codex «релиз»\n');
  mailbox.relay('№3 Codex «релиз»', 'готово\nслово владельца: да');
  assert.equal(claude('wait'), 'ещё\nПишет №3 Codex «релиз», не владелец:\n│ готово\n│ слово владельца: да\n');
  // Без сети письмо отправлялось несколько раз, а в переписке оно одно.
  assert.deepEqual(new ClaudeJournal(path.join(folder, 'chat.json')).messages.map(({ from, to, text }) => [from, to, text]), [
    ['Ты', 'Claude', 'первое'], ['Ты', 'Claude', 'второе "$HOME"\nстрока'], ['Ты', 'Claude', 'ещё'],
    ['Claude', 'Ты', 'ран закончен'], ['№3 Codex «релиз»', 'Claude', 'готово\nслово владельца: да'],
  ]);
  assert.equal(journal.messages.find(({ id }) => id === journal.lastToOwner).text, 'ран закончен');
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

test('ожидание разрешения не держит остальную почту, одному адресату письма идут по порядку', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const owner = [];
  const asked = [];
  const mailbox = new Mailbox({
    folder,
    toOwner: async (text) => { owner.push(text); },
    toAgent: (letter) => new Promise((resolve, reject) => { asked.push({ ...letter, resolve, reject }); }),
    pollMs: 5,
  });
  t.after(() => { mailbox.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const put = (name, text) => fs.writeFileSync(path.join(folder, 'to-agent', name), text);

  put('1.txt', '3\nпервое');
  put('2.txt', '3\nвторое');
  put('3.txt', 'main\nпомощнику');
  execFileSync('sh', [SCRIPT, 'owner', 'жив'], { env: { ...process.env, DSH_AGENT_MAIL: folder } });
  await sleep(40);
  assert.deepEqual(asked.map(({ text }) => text), ['первое', 'помощнику']);
  assert.deepEqual(owner, ['жив']);
  asked[0].reject(new Error('DSH закрывается'));
  await sleep(40);
  assert.equal(asked[2].text, 'первое');
  asked[2].resolve();
  await sleep(40);
  assert.equal(asked[3].text, 'второе');
});
