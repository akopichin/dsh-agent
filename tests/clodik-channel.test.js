import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ClodikChannel, RECOVERY_TEXT } from '../src/clodik-channel.js';

const agent = fileURLToPath(new URL('fake-agent.js', import.meta.url));

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-'));
  const store = path.join(base, 'store');
  const root = path.join(base, 'workers');
  fs.mkdirSync(store);
  const channels = [];
  t.after(async () => {
    for (const channel of channels) await channel.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {
    open: (options = {}) => {
      const channel = new ClodikChannel({
        id: 'w1', cwd: base, root, command: [process.execPath, agent], env: { ...process.env, FAKE_STORE: store }, restartDelayMs: 5, outageDelayMs: 5, ...options,
      });
      channels.push(channel);
      return channel;
    },
    store,
    state: () => JSON.parse(fs.readFileSync(path.join(root, 'w1/state.json'), 'utf8')),
    session: (id) => JSON.parse(fs.readFileSync(path.join(store, `${id}.json`), 'utf8')),
    starts: () => fs.readFileSync(path.join(store, 'starts'), 'utf8').trim().split('\n').map(Number),
    lock: path.join(root, 'w1/lock'),
    file: (name) => fs.readFileSync(path.join(root, 'w1', name), 'utf8'),
  };
}

const recovery = (text) => `${RECOVERY_TEXT}\n\nПоследнее поручение:\n${text}`;

const until = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 5); }); };

test('реплики идут в одну сессию с полными правами внутри контейнера', async (t) => {
  const env = setup(t);
  const channel = env.open();
  assert.deepEqual(await channel.ask('раз'), { text: 'реплик: 1, режим: bypassPermissions', stopReason: 'end_turn' });
  assert.equal((await channel.ask('два')).text, 'реплик: 2, режим: bypassPermissions');
  assert.equal(env.starts().length, 1);
  assert.equal(env.state().pendingTurn, null);
  assert.equal(env.file('answer.md'), 'реплик: 2, режим: bypassPermissions');
  assert.match(env.file('log.jsonl'), /agent_message_chunk/);
});

test('после смерти посреди реплики та же сессия продолжается', async (t) => {
  const env = setup(t);
  const channel = env.open();
  const restarts = [];
  channel.on('restart', (attempt) => restarts.push(attempt));
  assert.equal((await channel.ask('умри')).text, 'реплик: 2, режим: bypassPermissions');
  const session = env.session(env.state().sessionId);
  assert.deepEqual(session.prompts, ['умри', recovery('умри')]);
  assert.equal(session.resumed, 1);
  assert.deepEqual(restarts, [1]);
});

test('смерть между репликами чинится следующей репликой', async (t) => {
  const env = setup(t);
  const channel = env.open();
  await channel.ask('раз');
  process.kill(env.starts()[0], 'SIGKILL');
  await until(() => !channel.connected);
  assert.equal((await channel.ask('два')).text, 'реплик: 2, режим: bypassPermissions');
  assert.deepEqual(env.session(env.state().sessionId).prompts, ['раз', 'два']);
});

test('новый канал доводит реплику, прерванную смертью прошлого', async (t) => {
  const env = setup(t);
  const first = env.open();
  await first.ask('раз');
  await first.close();
  const state = env.state();
  fs.writeFileSync(path.join(path.dirname(env.lock), 'state.json'), JSON.stringify({ ...state, pendingTurn: 'сделай' }));
  const second = env.open();
  assert.equal((await second.resumePending()).text, 'реплик: 2, режим: bypassPermissions');
  assert.equal(await second.resumePending(), null);
  assert.deepEqual(env.session(state.sessionId).prompts, ['раз', recovery('сделай')]);
});

test('реплика, прерванная до создания сессии, отправляется заново', async (t) => {
  const env = setup(t);
  fs.mkdirSync(path.dirname(env.lock), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(env.lock), 'state.json'), JSON.stringify({ sessionId: null, pendingTurn: 'сделай' }));
  await env.open().resumePending();
  assert.deepEqual(env.session(env.state().sessionId).prompts, ['сделай']);
});

test('второй канал с тем же id не открывается, брошенная блокировка не мешает', async (t) => {
  const env = setup(t);
  const first = env.open();
  await first.ask('раз');
  await assert.rejects(env.open().ask('два'), /уже открыт/);
  await first.close();
  fs.writeFileSync(env.lock, '999999999');
  assert.match((await env.open().ask('два')).text, /реплик: 2/);
});

test('ошибка агента отдаётся сразу, без перезапуска', async (t) => {
  const env = setup(t);
  const channel = env.open();
  await assert.rejects(channel.ask('ошибка'), /Authentication required/);
  assert.equal(env.starts().length, 1);
  assert.equal(env.state().pendingTurn, null);
});

test('три неудачных подъёма подряд дают ошибку, реплика не теряется', async (t) => {
  const env = setup(t);
  const channel = env.open();
  await channel.ask('раз');
  fs.writeFileSync(path.join(env.store, 'broken'), '');
  await assert.rejects(channel.ask('умри'), /три раза подряд/);
  assert.equal(env.starts().length, 4);
  assert.equal(env.state().pendingTurn, 'умри');
});

test('реплика на ходу доходит, вторая обычная отклоняется', async (t) => {
  const env = setup(t);
  const channel = env.open();
  await assert.rejects(channel.steer('рано'), /не работает/);
  const answer = channel.ask('жди');
  await until(() => channel.busy && fs.existsSync(path.join(env.store, `${channel.sessionId}.json`))
    && env.session(channel.sessionId).prompts.length === 1);
  await assert.rejects(channel.ask('ещё'), /уже работает/);
  await channel.steer('быстрее');
  assert.equal((await answer).text, 'учёл: быстрее');
});

test('прерывание заканчивает реплику', async (t) => {
  const env = setup(t);
  const channel = env.open();
  const answer = channel.ask('жди');
  await until(() => channel.sessionId && env.session(channel.sessionId).prompts.length === 1);
  channel.interrupt();
  assert.equal((await answer).stopReason, 'cancelled');
});

test('на запрос прав отвечает разрешением', async (t) => {
  assert.equal((await setup(t).open().ask('права')).text, 'yes');
});

test('после отказа при подключении следующая реплика подключается заново', async (t) => {
  const env = setup(t);
  const channel = env.open();
  fs.writeFileSync(path.join(env.store, 'refuse'), '');
  await assert.rejects(channel.ask('раз'), /отказ/);
  assert.equal(channel.connected, false);
  fs.rmSync(path.join(env.store, 'refuse'));
  assert.equal((await channel.ask('раз')).text, 'реплик: 1, режим: bypassPermissions');
});

test('слова до и после инструмента не слипаются', async (t) => {
  assert.equal((await setup(t).open().ask('инструмент')).text, 'смотрю\n\nготово');
});

test('пока нет сети, канал сообщает об этом и сам возвращается к реплике', async (t) => {
  const env = setup(t);
  const channel = env.open();
  const reports = [];
  channel.on('waiting', (reason) => reports.push(reason));
  assert.equal((await channel.ask('сеть')).text, 'реплик: 2, режим: bypassPermissions');
  assert.deepEqual(reports, ['Reconnecting, attempt 1 of 10.', 'API Error: нет сети']);
  assert.deepEqual(env.session(channel.sessionId).prompts, ['сеть', recovery('сеть')]);
  assert.equal(env.starts().length, 1);
});

test('отказ, который повтором не лечится, становится ошибкой', async (t) => {
  await assert.rejects(setup(t).open().ask('лимит'), /лимит исчерпан/);
});

test('дописанное на ходу не теряется при обрыве', async (t) => {
  const env = setup(t);
  const channel = env.open();
  const answer = channel.ask('жди');
  await until(() => channel.sessionId && env.session(channel.sessionId).prompts.length === 1);
  await channel.steer('упади').catch(() => {});
  await answer;
  assert.equal(env.session(channel.sessionId).prompts[1], recovery('жди\n\nупади'));
});

test('во время ожидания сети реплику можно дополнить и прервать', async (t) => {
  const env = setup(t);
  const channel = env.open({ outageDelayMs: 60_000 });
  let answer = channel.ask('сеть');
  await until(() => channel.waiting);
  await channel.steer('и проверь');
  assert.equal(env.state().pendingTurn, 'сеть\n\nи проверь');
  channel.interrupt();
  assert.equal((await answer).stopReason, 'cancelled');
  assert.equal(env.state().pendingTurn, null);

  answer = channel.ask('сеть');
  await until(() => channel.waiting);
  const closed = assert.rejects(answer, /Канал закрыт/);
  await channel.close();
  await closed;
  assert.equal(env.state().pendingTurn, 'сеть');
});
