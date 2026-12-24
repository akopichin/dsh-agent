import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Store } from '../src/store.js';
import { Tasks } from '../src/tasks.js';
import { toolsFor } from '../src/tools.js';

const wait = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 2); }); };

class FakeSessions extends EventEmitter {
  prompts = [];
  created = 0;
  cancelled = [];
  failing = new Set();

  async create({ agentPreset }) { this.created += 1; this.preset = agentPreset; return { sessionId: `ведущий${this.created}` }; }

  async rename() {}

  cancel({ sessionId }) { this.cancelled.push(sessionId); }

  async prompt({ sessionId, requestId, content }) {
    if (this.failing.has(sessionId)) throw new Error('недоступна');
    this.prompts.push({ sessionId, requestId, text: content[0].text });
  }

  async* follow({ address }, signal) {
    yield { type: 'snapshot', records: [] };
    while (!signal.aborted) {
      const [sessionId, message] = await new Promise((resolve, reject) => {
        this.once('failure', (...args) => resolve(args));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      if (sessionId === address.sessionId) yield { type: 'event', event: { type: 'turn/end', data: { reason: { kind: 'error', error: { message } } } } };
    }
  }

  to(sessionId) { return this.prompts.filter((prompt) => prompt.sessionId === sessionId).map(({ text }) => text); }
}

class FakeChannel extends EventEmitter {
  asked = [];
  steered = [];
  turn = null;
  closed = false;
  pending = null;

  get busy() { return this.turn !== null; }

  ask(text) {
    this.asked.push(text);
    this.turn = Promise.withResolvers();
    return this.turn.promise.finally(() => { this.turn = null; });
  }

  async resumePending() { return this.pending; }

  async steer(text) {
    if (this.late) { this.answer('готово'); throw new Error('Нет идущей реплики'); }
    this.steered.push(text);
  }

  answer(text, stopReason = 'end_turn') { this.turn.resolve({ text, stopReason }); }

  interrupt() { this.interrupted = true; }

  async close() { this.closed = true; this.turn?.reject(new Error('Канал закрыт')); }
}

function setup(t, root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tasks-')), sessions = new FakeSessions()) {
  const channels = [];
  const store = new Store(path.join(root, 'state.db'));
  const tasks = new Tasks({
    store, sessions, root, mainSession: () => 'главный', retryDelayMs: 2,
    openChannel: ({ id }) => { const channel = new FakeChannel(); channel.id = id; channels.push(channel); return channel; },
  });
  const tools = (role) => Object.fromEntries(toolsFor(role, tasks).map((tool) => [tool.name, tool]));
  const [main, leader] = [tools('main'), tools('leader')];
  let open = true;
  const close = async () => { if (open) { open = false; await tasks.close(); store.close(); } };
  t.after(async () => { await close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    root, sessions, store, tasks, channels, close,
    main: (name, args = {}) => main[name].execute(args, {}),
    leader: (name, args = {}, session = 'ведущий1') => leader[name].execute(args, { agent: { session: { id: session } } }),
    async begin() {
      await main.task_create.execute({ title: 'релиз', cwd: root, instructions: 'доведи 4.0.0' }, {});
      await wait(() => sessions.to('ведущий1').length === 1);
      return store.activeTasks()[0];
    },
  };
}

test('задача проходит путь от поручения до итога, слова clodik доходят дословно', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  assert.equal(env.sessions.preset, 'dsh-agent-leader');
  assert.match(env.sessions.to('ведущий1')[0], /доведи 4\.0\.0/);

  await env.leader('clodik_send', { text: 'сделай' });
  env.channels[0].answer('Нужен `push` в **main**?');
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /Нужен `push` в \*\*main\*\*\?/);

  await env.leader('ask_owner', { text: 'Разрешаешь?', quote_clodik: true });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /❓[^]*Разрешаешь\?[^]*Нужен `push` в \*\*main\*\*\?/);

  await env.main('task_message', { task: task.id, text: 'нет' });
  await wait(() => env.sessions.to('ведущий1').at(-1).endsWith('нет'));

  await env.leader('progress', { text: 'Состояние: почти всё' });
  assert.match(await env.main('task_list'), /релиз[^]*идёт[^]*почти всё/);

  await env.leader('task_finish', { ok: true, result: 'всё готово' });
  await wait(() => env.sessions.to('главный').length === 2);
  assert.match(env.sessions.to('главный')[1], /✅[^]*всё готово/);
  assert.equal(env.channels[0].closed, true);
  await assert.rejects(env.leader('clodik_send', { text: 'ещё' }), /активной задачи нет/);
});

test('занятому clodik текст дописывается, опоздавший становится новым поручением', async (t) => {
  const env = setup(t);
  await env.begin();
  await env.leader('clodik_send', { text: 'раз' });
  await env.leader('clodik_send', { text: 'два' });
  assert.deepEqual(env.channels[0].steered, ['два']);
  env.channels[0].late = true;
  await env.leader('clodik_send', { text: 'три' });
  assert.deepEqual(env.channels[0].asked, ['раз', 'три']);
  assert.equal(env.sessions.to('ведущий1').length, 2);
});

test('фоновое сообщение, остановка и отказ clodik будят тех, кого нужно', async (t) => {
  const env = setup(t);
  await env.begin();
  await env.leader('clodik_send', { text: 'раз' });
  env.channels[0].emit('message', 'тесты прошли');
  env.channels[0].emit('stopped', 'нет сети');
  env.channels[0].turn.reject(new Error('не поднялся'));
  await wait(() => env.sessions.to('ведущий1').length === 4 && env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('ведущий1')[1], /тесты прошли/);
  assert.match(env.sessions.to('ведущий1')[2], /нет сети/);
  assert.match(env.sessions.to('главный')[0], /⚠️[^]*не поднялся/);
  env.sessions.emit('failure', 'ведущий1', 'лимит модели');
  await wait(() => env.sessions.to('главный').length === 2);
  assert.match(env.sessions.to('главный')[1], /лимит модели/);
});

test('после перезапуска задача продолжается с тем же ведущим, недоставленное доходит', async (t) => {
  const first = setup(t);
  await first.begin();
  await first.leader('clodik_send', { text: 'раз' });
  first.sessions.failing.add('главный');
  await first.leader('ask_owner', { text: 'вопрос до сбоя', quote_clodik: false });
  await first.close();
  assert.equal(first.sessions.to('ведущий1').length, 1);

  first.sessions.failing.clear();
  const second = setup(t, first.root, first.sessions);
  second.tasks.start();
  await wait(() => second.sessions.to('главный').length === 1 && second.sessions.to('ведущий1').length === 2);
  assert.match(second.sessions.to('ведущий1')[1], /перезапускался/);
  assert.equal(second.sessions.created, 1);
  assert.equal(second.channels.length, 1);
  assert.equal(new Set(second.sessions.prompts.map(({ requestId }) => requestId)).size, second.sessions.prompts.length);
});

test('недоступная сессия не держит остальных', async (t) => {
  const env = setup(t);
  env.sessions.failing.add('ведущий1');
  await env.main('task_create', { title: 'первая', cwd: env.root, instructions: 'а' });
  await env.main('task_create', { title: 'вторая', cwd: env.root, instructions: 'б' });
  await wait(() => env.sessions.to('ведущий2').length === 1);
  env.sessions.failing.clear();
  await wait(() => env.sessions.to('ведущий1').length === 1);
});

test('остановка задачи и запрет новых поручений', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  env.tasks.paused = true;
  await assert.rejects(env.leader('clodik_send', { text: 'раз' }), /\/start_work/);
  await assert.rejects(env.main('task_create', { title: 'x', cwd: env.root, instructions: 'y' }), /\/start_work/);
  await env.main('task_stop', { task: task.id });
  assert.deepEqual(env.sessions.cancelled, ['ведущий1']);
  assert.equal(env.channels[0].closed, true);
  await assert.rejects(env.main('task_message', { task: task.id, text: 'эй' }), /активной задачи нет/);
});

test('ошибочные параметры объясняются модели', async (t) => {
  const env = setup(t);
  await assert.rejects(env.main('task_create', { title: 'x' }), /cwd, instructions/);
  await assert.rejects(env.main('task_create', { title: 'x', cwd: '/нет/такой', instructions: 'y' }), /Нет папки/);
  await assert.rejects(env.leader('progress', { text: 'x' }, 'чужая'), /активной задачи нет/);
});
