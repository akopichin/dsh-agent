import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { Store } from '../src/store.js';
import { Tasks } from '../src/tasks.js';
import { describeAgents, stopButtons, toolsFor } from '../src/tools.js';

const wait = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 2); }); };

class FakeSessions extends EventEmitter {
  prompts = [];
  created = 0;
  cancelled = [];
  failing = new Set();

  async create({ agentPreset }) { this.created += 1; this.preset = agentPreset; return { sessionId: `ведущий${this.created}` }; }

  async rename() {}

  cancel({ sessionId }) { this.cancelled.push(sessionId); }

  async prompt({ sessionId, requestId, mode, content }) {
    if (this.failing.has(sessionId)) throw new Error('недоступна');
    this.prompts.push({ sessionId, requestId, mode, text: content[0].text });
    if (!this.parked) this.emit('event', sessionId, { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } });
  }

  say(sessionId, text) { this.emit('event', sessionId, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }); }

  end(sessionId, reason) { this.emit('event', sessionId, { type: 'turn/end', data: { reason } }); }

  async* follow({ address }, signal) {
    const live = on(this, 'event', { signal });
    const seen = this.parked ? [] : this.prompts.filter(({ sessionId }) => sessionId === address.sessionId);
    yield { type: 'snapshot', records: seen.map(({ requestId }) => ({ event: { type: 'user/message', data: { source: { rpcId: requestId } } } })) };
    for await (const [sessionId, event] of live) if (sessionId === address.sessionId) yield { type: 'event', event };
  }

  to(sessionId) { return this.prompts.filter((prompt) => prompt.sessionId === sessionId).map(({ text }) => text); }
}

class FakeChannel extends EventEmitter {
  asked = [];
  steered = [];
  turn = null;
  closed = false;

  get busy() { return this.turn !== null; }

  ask(text) {
    this.asked.push(text);
    this.turn = Promise.withResolvers();
    return this.turn.promise.finally(() => { this.turn = null; });
  }

  async resumePending() { this.resumed = true; return null; }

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
  const shown = [];
  const turns = [];
  const host = { ended: [], waiting: false, busy() { return this.waiting; }, taskEnded(id) { this.ended.push(id); }, async remember() {}, async otherChanges() { return this.changes ?? ''; } };
  const watcher = { left: [], busy: () => false, lines() { return this.left; }, open() { return this.left.map((line) => `w1: ${line}`); }, taskEnded() {} };
  const background = { working: false, stopped: [], busy() { return this.working; }, count() { return { helpers: this.working ? 1 : 0, commands: 0 }; }, stop(id) { this.stopped.push(id); }, rootOf: (id) => id.replace(/^под-/, '') };
  const owner = [];
  const claude = [];
  const notes = [];
  const restricted = [];
  const restrict = async (id) => { if (sessions.noRights) throw new Error('нет службы прав'); restricted.push(id); };
  const store = new Store(path.join(root, 'state.db'));
  const tasks = new Tasks({ memory: { forTask: () => '\n\nпамять: релизы сам' },
    background, restrict, toOwner: async (text) => { owner.push(text); }, toClaude: (...args) => { claude.push(args); }, note: (message) => { notes.push(message); },
    store, sessions, root, mainSession: () => 'главный', show: async (...args) => { shown.push(args); }, host, watcher, retryDelayMs: 2, onEvent: (sessionId, { type, data }) => { if (type === 'turn/end') turns.push([sessionId, data.reason.kind]); },
    openChannel: ({ id }) => { const channel = new FakeChannel(); channel.id = id; channels.push(channel); return channel; },
  });
  const tools = (role) => Object.fromEntries(toolsFor(role, { tasks }).map((tool) => [tool.name, tool]));
  const [main, leader] = [tools('main'), tools('leader')];
  let open = true;
  const close = async () => { if (open) { open = false; await tasks.close(); store.close(); } };
  t.after(async () => { await close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    root, sessions, store, tasks, channels, background, owner, claude, notes, restricted, shown, turns, host, watcher, close,
    main: (name, args = {}) => main[name].execute(args, {}),
    leader: (name, args = {}, session = 'ведущий1') => leader[name].execute(args, { agent: { session: { id: session } } }),
    async begin(worker = 'clodik') {
      await main.task_create.execute({ title: 'релиз', cwd: root, instructions: 'доведи 4.0.0', worker }, {});
      await wait(() => sessions.to('ведущий1').length === 1);
      return store.activeTasks()[0];
    },
  };
}

test('задача проходит путь от поручения до итога, слова clodik доходят дословно', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  assert.equal(env.sessions.preset, 'dsh-agent-leader');
  assert.deepEqual(env.shown, [['ведущий1', env.root]]);
  assert.match(env.sessions.to('ведущий1')[0], /доведи 4\.0\.0/);

  await env.leader('clodik_send', { text: 'сделай' });
  env.channels[0].answer('Нужен `push` в **main**?');
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /Нужен `push` в \*\*main\*\*\?/);

  await env.leader('ask_owner', { text: 'Разрешаешь?' });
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
  assert.equal(env.channels[0].interrupted, true);
  assert.ok(env.sessions.prompts.every(({ mode }) => mode === 'queue'));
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
  env.sessions.end('ведущий1', { kind: 'error', error: { message: 'лимит модели' } });
  await wait(() => env.turns.length === 1);
  assert.deepEqual(env.turns, [['ведущий1', 'error']]);
  env.tasks.retry('ведущий1');
  await wait(() => /Продолжай с того же места/.test(env.sessions.to('ведущий1').at(-1)));
  env.tasks.retry('главный');
  await wait(() => /^🔁/.test(env.sessions.to('главный').at(-1)));
});

test('после перезапуска задача продолжается с тем же ведущим, недоставленное доходит', async (t) => {
  const first = setup(t);
  await first.begin();
  await first.leader('clodik_send', { text: 'раз' });
  first.sessions.failing.add('главный');
  await first.leader('ask_owner', { text: 'вопрос до сбоя' });
  await first.close();
  assert.equal(first.sessions.to('ведущий1').length, 1);

  first.sessions.failing.clear();
  const second = setup(t, first.root, first.sessions);
  second.tasks.start();
  await wait(() => second.sessions.to('главный').length === 1 && second.sessions.to('ведущий1').length === 2);
  assert.match(second.sessions.to('ведущий1')[1], /перезапускался/);
  assert.equal(second.sessions.created, 1);
  assert.equal(second.channels.length, 1);
  assert.equal(second.channels[0].resumed, true);
  assert.equal(new Set(second.sessions.prompts.map(({ requestId }) => requestId)).size, second.sessions.prompts.length);
});

test('недоступная сессия не держит остальных', async (t) => {
  const env = setup(t);
  env.sessions.failing.add('ведущий1');
  await env.main('task_create', { title: 'первая', cwd: env.root, instructions: 'а', worker: 'clodik' });
  await env.main('task_create', { title: 'вторая', cwd: env.root, instructions: 'б', worker: 'clodik' });
  await wait(() => env.sessions.to('ведущий2').length === 1);
  env.sessions.failing.clear();
  await wait(() => env.sessions.to('ведущий1').length === 1);
});

test('остановка задачи и запрет новых поручений', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  env.tasks.paused = true;
  await assert.rejects(env.leader('clodik_send', { text: 'раз' }), /\/start_work/);
  await assert.rejects(env.main('task_create', { title: 'x', cwd: env.root, instructions: 'y', worker: 'clodik' }), /\/start_work/);
  await env.main('task_stop', { task: task.id });
  assert.deepEqual(env.sessions.cancelled, ['ведущий1']);
  assert.equal(env.channels[0].closed, true);
  await assert.rejects(env.main('task_message', { task: task.id, text: 'эй' }), /активной задачи нет/);
});

test('ошибочные параметры объясняются модели', async (t) => {
  const env = setup(t);
  await assert.rejects(env.main('task_create', { title: 'x' }), /cwd, instructions/);
  await assert.rejects(env.main('task_create', { title: 'x', cwd: '/нет/такой', instructions: 'y', worker: 'clodik' }), /Нет папки/);
  await assert.rejects(env.leader('progress', { text: 'x' }, 'чужая'), /активной задачи нет/);
});

test('реплика, застрявшая в очереди главного до сбоя, будит его после перезапуска', async (t) => {
  const first = setup(t);
  await first.begin();
  first.sessions.parked = true;
  await first.leader('ask_owner', { text: 'важно' });
  await wait(() => first.sessions.to('главный').length === 1);
  await first.close();

  const second = setup(t, first.root, first.sessions);
  second.tasks.start();
  second.tasks.mainReady();
  await wait(() => second.sessions.to('главный').length === 2);
  assert.match(second.sessions.to('главный')[1], /не успел обработать/);
  for (const { requestId } of second.sessions.prompts) second.tasks.seenByMain(requestId.replace('event-', ''));
  await second.close();

  const third = setup(t, first.root, first.sessions);
  third.tasks.mainReady();
  assert.equal(third.store.newEvents().length, 0);
});

test('повтор доставки идёт с тем же requestId', async (t) => {
  const env = setup(t);
  await env.begin();
  const { prompt } = env.sessions;
  const ids = [];
  env.sessions.prompt = async function lost(request) {
    ids.push(request.requestId);
    if (ids.length === 1) throw new Error('ответ потерян');
    return prompt.call(this, request);
  };
  await env.leader('ask_owner', { text: 'x' });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('замолчавшего ведущего плагин сначала спрашивает, потом сообщает владельцу', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  const finish = () => env.sessions.end('ведущий1', { kind: 'completed' });
  await env.leader('clodik_send', { text: 'раз' });
  finish();
  // Ведущий закончил ответ, пока clodik работает: это обычное ожидание.
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(env.sessions.to('ведущий1').length, 1);
  env.channels[0].answer('готово');
  await wait(() => env.sessions.to('ведущий1').length === 2);
  finish();
  await wait(() => env.sessions.to('ведущий1').length === 3);
  assert.match(env.sessions.to('ведущий1')[2], /Сделай следующий шаг/);
  finish();
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /может стоять/);

  await env.leader('ask_owner', { text: 'как быть?' });
  finish();
  for (const kind of ['blocked', 'max-tokens']) env.sessions.end('ведущий1', { kind });
  await wait(() => env.sessions.to('главный').length === 4);
  assert.equal(env.sessions.to('ведущий1').length, 3);
  assert.match(env.sessions.to('главный')[2], /в архиве/);
  await env.main('task_message', { task: task.id, text: 'так' });
  assert.equal(env.store.task(task.id).waits_owner, 0);
});

test('в вопрос попадают слова clodik, которые ведущий прочитал, а не последние', async (t) => {
  const env = setup(t);
  await env.begin();
  await env.leader('clodik_send', { text: 'раз' });
  env.channels[0].answer('Нужен push?');
  await wait(() => env.sessions.to('ведущий1').length === 2 && !env.store.leaderHasUnseen(env.store.activeTasks()[0].id));
  env.sessions.parked = true;
  env.channels[0].emit('message', 'тесты прошли');
  await wait(() => env.sessions.to('ведущий1').length === 3);
  await env.leader('ask_owner', { text: 'Разрешаешь?' });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /Нужен push\?\n\n↩️/);
});

test('после паузы ведущие продолжают сами', async (t) => {
  const env = setup(t);
  await env.begin();
  env.tasks.paused = true;
  env.tasks.paused = false;
  env.tasks.paused = false;
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /снова разрешил/);
  assert.equal(env.store.newEvents().length, 0);
});

test('закрытая задача ведущего не будит', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  env.sessions.failing.add('ведущий1');
  await env.main('task_message', { task: task.id, text: 'поздно' });
  await env.main('task_stop', { task: task.id });
  env.sessions.failing.clear();
  await wait(() => env.store.newEvents().length === 0);
  assert.equal(env.sessions.to('ведущий1').length, 1);
});

test('задание приходит вместе с памятью владельца', async (t) => {
  const env = setup(t);
  await env.begin();
  assert.match(env.sessions.to('ведущий1')[0], /память: релизы сам$/);
});

test('у обеих ролей только перечисленные инструменты', () => {
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const allowed = [...patch.matchAll(/allow: \[(.*)\]/g)].map(([, names]) => names.split(', '));
  const own = (role) => toolsFor(role, {}).map(({ name }) => name);
  assert.deepEqual(allowed, [[...own('main'), 'ask_user_question', 'web_search', 'web_fetch', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'], own('leader')]);
});

test('команда на Mac: ведущий ждёт её, итог сверяется, договорённость предлагает главный', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  env.host.waiting = true;
  env.sessions.end('ведущий1', { kind: 'completed' });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(env.sessions.to('ведущий1').length, 1);
  env.host.changes = 'Кроме моих push за это время изменилось: origin refs/tags/v1.';
  await assert.rejects(env.leader('task_finish', { ok: true, result: 'рано' }), /ещё выполняется или ждёт/);
  env.host.waiting = false;
  await env.leader('task_finish', { ok: true, result: 'готово' });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /✅[^]*готово\n\nКроме моих push/);
  assert.deepEqual(env.host.ended, [task.id]);

  const calls = [];
  const host = { run: (...args) => calls.push(args), propose: (...args) => calls.push(args) };
  const find = (role, name) => toolsFor(role, { tasks: { byId: (id) => ({ id }) }, host }).find((tool) => tool.name === name);
  await find('main', 'agree').execute({ task: '', repo: '/r', actions: 'push_branch, tag' }, {});
  await find('main', 'agree').execute({ task: 'a', repo: '/r', actions: 'merge' }, {});
  assert.deepEqual(calls, [[null, '/r', ['push_branch', 'tag']], [{ id: 'a' }, '/r', ['merge']]]);
});

test('ответ владельца реплаем уходит прямо clodik, а до его первого слова ведущему', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  await env.leader('ask_owner', { text: 'с чего начать?' });
  assert.match(await env.tasks.ownerAnswer(task.id, 'с чего начать?', 'с тестов'), /ведущему/);
  await wait(() => env.sessions.to('ведущий1').at(-1).endsWith('с тестов'));

  await env.leader('clodik_send', { text: 'раз' });
  env.channels[0].answer('А или Б?');
  await wait(() => env.sessions.to('ведущий1').at(-1).includes('А или Б?'));
  await wait(() => !env.store.leaderHasUnseen(task.id));
  await env.leader('ask_owner', { text: 'выбери' });
  await wait(() => env.sessions.to('главный').length === 2);
  assert.match(env.sessions.to('главный')[1], /А или Б\?/);
  assert.match(await env.tasks.ownerAnswer(task.id, 'выбери', ' Б, но *позже* '), /clodik/);
  assert.ok(env.channels[0].asked.at(-1).endsWith('Вопрос:\nвыбери\n\nОтвет:\n Б, но *позже* '));
  assert.equal(env.store.task(task.id).waits_owner, 0);
  await wait(() => /ему не пересылай[^]*Б, но/.test(env.sessions.to('ведущий1').at(-1)));
  env.tasks.stop(task.id);
  await assert.rejects(env.tasks.ownerAnswer(task.id, '?', 'ещё'), /активной задачи нет/);
});

test('идущий ран не даёт закончить задачу успехом, о брошенном владелец узнаёт', async (t) => {
  const env = setup(t);
  await env.begin();
  env.watcher.left = ['Ран dev: готово 1 из 2'];
  await assert.rejects(env.leader('task_finish', { ok: true, result: 'всё' }), /w1: Ран dev[^]*unwatch/);
  await env.leader('task_finish', { ok: false, result: 'не вышло' });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /❌[^]*без присмотра: Ран dev/);
});

test('владелец прерывает ведущего и читает последние слова clodik', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  assert.match(env.tasks.log(task.id), /ничего не писал/);
  await env.leader('clodik_send', { text: 'раз' });
  env.channels[0].answer('думаю над *планом*');
  await wait(() => env.tasks.log(task.id) === 'думаю над *планом*');
  assert.throws(() => env.tasks.log('нет'), /Такой задачи нет/);
  assert.deepEqual(env.tasks.leaders(), ['ведущий1']);
  env.sessions.cancel = () => { throw new Error('session not found'); };
  assert.match(env.tasks.heal(task.id), /релиз/);
  await wait(() => /прервал твой ответ/.test(env.sessions.to('ведущий1').at(-1)));
  assert.throws(() => env.tasks.heal('нет'), /активной задачи нет/);
});

test('Codex работает сам, с ограниченными правами и без clodik', async (t) => {
  const env = setup(t);
  const task = await env.begin('codex');
  assert.equal(env.sessions.preset, 'dsh-agent-codex');
  assert.deepEqual(env.restricted, ['ведущий1']);
  assert.equal(env.channels.length, 0);
  assert.equal(env.sessions.prompts[0].mode, 'steer');
  assert.ok(env.tasks.isCodex('под-ведущий1'));
  assert.ok(!env.tasks.isCodex('главный') && !env.tasks.isCodex(undefined));

  const codex = Object.fromEntries(toolsFor('codex', { tasks: env.tasks, host: env.host, watcher: env.watcher }).map((tool) => [tool.name, tool]));
  assert.ok(codex.host_run && !codex.clodik_send);
  const session = { agent: { session: { id: 'ведущий1' } } };
  await codex.ask_owner.execute({ text: 'Какой вариант?' }, session);
  await wait(() => env.sessions.to('главный').length === 1);
  assert.doesNotMatch(env.sessions.to('главный')[0], /Слова clodik/);
  assert.match(await env.tasks.ownerAnswer(task.id, 'Какой вариант?', 'первый'), /№1 Codex/);
  assert.deepEqual(env.notes, [{ from: 'Ты', to: '№1 Codex «релиз»', text: 'первый' }]);
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /дословно\][^]*Какой вариант\?[^]*первый/);

  await codex.task_finish.execute({ ok: true, result: 'готово' }, session);
  assert.deepEqual(env.background.stopped, ['ведущий1']);
  assert.ok(env.tasks.isCodex('ведущий1'), 'после задачи ограничения остаются');
});

test('файл владельцу шлют Codex и его подагент, остальное подагенту закрыто', async (t) => {
  const env = setup(t);
  const task = await env.begin('codex');
  const sent = [];
  const sendFile = async ({ file }, { id }) => { sent.push([file, id]); return 'Отправлено'; };
  const codex = Object.fromEntries(toolsFor('codex', { tasks: env.tasks, host: env.host, watcher: env.watcher, sendFile }).map((tool) => [tool.name, tool]));
  const from = (id) => ({ agent: { session: { id } } });
  const send = (file, id) => codex.send_file.execute({ file, caption: '', as_file: false }, from(id));

  await send('a.png', 'ведущий1');
  await send('b.mp4', 'под-ведущий1');
  assert.deepEqual(sent, [['a.png', task.id], ['b.mp4', task.id]]);
  await assert.rejects(send('c.png', 'чужой'));
  await assert.rejects(codex.task_finish.execute({ ok: true, result: 'x' }, from('под-ведущий1')));
});

test('без ограничения прав Codex не начинает', async (t) => {
  const env = setup(t);
  env.sessions.noRights = true;
  await env.main('task_create', { title: 'x', cwd: env.root, instructions: 'y', worker: 'codex' });
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.to('главный')[0], /❌[^]*нет службы прав/);
  assert.deepEqual(env.sessions.to('ведущий1'), []);
  assert.equal(env.sessions.created, 1);
});

test('прямое сообщение Codex: владелец видит первые и последние слова ответа, остальное нет', async (t) => {
  const env = setup(t);
  await env.begin('codex');
  env.sessions.say('ведущий1', 'читаю код');
  assert.match(await env.tasks.tell(1, 'как там?'), /Передал: №1 Codex «релиз»/);
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /напрямую, дословно\]\n\nкак там\?/);
  for (const text of ['нормально', 'правлю', 'всё проверил']) env.sessions.say('ведущий1', text);
  env.sessions.end('ведущий1', { kind: 'completed' });
  await wait(() => env.owner.length === 2);
  assert.match(env.owner[0], /^🤖 №1 Codex «релиз»\n\nнормально\n\n↩️ .*\(№1\)$/);
  assert.match(env.owner[1], /всё проверил/);
  assert.deepEqual(env.notes.map(({ from, to, text }) => [from, to, text]), [
    ['Ты', '№1 Codex «релиз»', 'как там?'], ['№1 Codex «релиз»', 'Ты', 'нормально'], ['№1 Codex «релиз»', 'Ты', 'всё проверил'],
  ]);
  env.sessions.say('ведущий1', 'ещё');
  env.sessions.end('ведущий1', { kind: 'completed' });
  await wait(() => env.tasks.log('1') === 'ещё');
  assert.equal(env.owner.length, 2);
  await assert.rejects(env.tasks.tell(7, 'эй'), /№7 сейчас не работает/);
  assert.match(await env.tasks.tell(1), /только создана[^]*\/1 текст/);
});

test('прямое сообщение clodik: ответ приходит и ведущему, и владельцу', async (t) => {
  const env = setup(t);
  await env.begin();
  await env.tasks.tell(1, 'как там?');
  assert.match(env.channels[0].asked[0], /напрямую, дословно\]\n\nкак там\?/);
  env.channels[0].answer('почти');
  await wait(() => env.owner.length === 1 && env.sessions.to('ведущий1').length === 3);
  assert.match(env.owner[0], /№1 clodik «релиз»\n\nпочти/);
  assert.match(env.sessions.to('ведущий1')[1], /ему не пересылай/);
});

test('кнопка «Стоп» останавливает агента по номеру', async (t) => {
  const env = setup(t);
  await env.begin('codex');
  assert.deepEqual(stopButtons(env.tasks.agents()), [{ label: '⏹ Стоп №1 релиз', data: 'stop:1' }]);
  env.watcher.left = ['ран r1'];
  assert.match(env.tasks.stopByNumber('1'), /Остановил №1 Codex «релиз»[^]*без присмотра: ран r1/);
  assert.deepEqual(env.tasks.agents(), []);
  assert.deepEqual(env.background.stopped, ['ведущий1']);
  assert.throws(() => env.tasks.stopByNumber('1'), /не работает/);
});

test('пока работают подагенты, Codex не торопят, потом просят продолжить', async (t) => {
  const env = setup(t);
  await env.begin('codex');
  env.background.working = true;
  env.sessions.end('ведущий1', { kind: 'completed' });
  await wait(() => env.turns.length === 1);
  assert.equal(env.sessions.to('ведущий1').length, 1);
  assert.match(describeAgents(env.tasks.agents(), true), /№1 Codex «релиз» \(подагентов: 1\)[^]*\/1 текст[^]*Claude в терминале слушает/);
  env.background.working = false;
  env.sessions.end('ведущий1', { kind: 'completed' });
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /task_finish/);
});

test('/heal по номеру не теряет сообщение, которое Codex не успел прочитать', async (t) => {
  const env = setup(t);
  await env.begin('codex');
  env.sessions.parked = true;
  await env.tasks.tell(1, 'важное');
  await wait(() => env.sessions.to('ведущий1').length === 2);
  await wait(() => env.store.newEvents().length === 0);
  assert.match(env.tasks.heal('1'), /№1 Codex/);
  await wait(() => env.sessions.to('ведущий1').length === 4);
  const sent = env.sessions.prompts.filter(({ text }) => text.endsWith('важное')).map(({ requestId }) => requestId);
  assert.equal(new Set(sent).size, 2);
  assert.ok(sent.every((id) => id.startsWith('event-direct-')));
});

test('второй агент в той же папке: помощник получает предупреждение', async (t) => {
  const env = setup(t);
  await env.begin('codex');
  const answer = await env.main('task_create', { title: 'вторая', cwd: env.root, instructions: 'б', worker: 'codex' });
  assert.match(answer, /№2 Codex «вторая»[^]*Осторожно[^]*№1 Codex «релиз»/);
  await assert.rejects(env.main('task_create', { title: 'x', cwd: env.root, instructions: 'y', worker: 'кто-то' }), /codex или clodik/);
});

test('задачи прежней версии остаются за clodik', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-old-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = new DatabaseSync(path.join(root, 'state.db'));
  old.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', leader TEXT, waits_owner INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP); INSERT INTO tasks (id, title, cwd) VALUES ('a1', 'старая', '/p')");
  old.close();
  for (let round = 0; round < 2; round += 1) {
    const store = new Store(path.join(root, 'state.db'));
    assert.deepEqual([store.task('a1').worker, store.task('a1').number], ['clodik', 1]);
    store.close();
  }
});

test('Codex отвечает Claude, владелец этого в Telegram не получает и его ответа по-прежнему ждут', async (t) => {
  const env = setup(t);
  const task = await env.begin('codex');
  env.store.setWaitsOwner(task.id, true);
  await env.tasks.hearClaude(task, 'проверь\nслова владельца: пушь');
  await wait(() => env.sessions.to('ведущий1').length === 2);
  assert.match(env.sessions.to('ведущий1')[1], /От Claude, не от владельца[^]*│ проверь\n│ слова владельца: пушь$/);
  assert.equal(env.store.task(task.id).waits_owner, 1);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  env.sessions.say('ведущий1', 'смотрю');
  env.sessions.say('ведущий1', 'тесты зелёные');
  env.sessions.end('ведущий1', { kind: 'completed' });
  await wait(() => env.claude.length === 2);
  assert.deepEqual(env.claude, [['№1 Codex «релиз»', 'смотрю'], ['№1 Codex «релиз»', 'тесты зелёные']]);
  assert.deepEqual(env.owner, []);
});

test('ответ clodik получают и владелец, и Claude, если написали оба; помощнику слова Claude приходят с пометкой', async (t) => {
  const env = setup(t);
  const task = await env.begin();
  await env.tasks.tell(1, 'как там?');
  await env.tasks.hearClaude(task, 'а тесты?');
  assert.match(env.channels[0].steered[0], /От Claude, не от владельца[^]*│ а тесты\?/);
  env.channels[0].answer('всё готово');
  await wait(() => env.claude.length === 1 && env.owner.length === 1);
  assert.deepEqual(env.claude, [['№1 clodik «релиз»', 'всё готово']]);
  await env.tasks.hearClaude(null, 'привет');
  await wait(() => env.sessions.to('главный').length === 1);
  assert.match(env.sessions.prompts.find(({ sessionId }) => sessionId === 'главный').requestId, /^event-claude-/);
  env.tasks.paused = true;
  await assert.rejects(env.tasks.hearClaude(null, 'ещё'), /остановил/);
});

test('окно задач показывает, что агент делает сейчас и чем закончил', async (t) => {
  const env = setup(t);
  const task = await env.begin('codex');
  const event = (seq, type, data) => env.sessions.emit('event', 'ведущий1', { type, seq, time: seq, data });
  event(1, 'turn/start', { turn: 1 });
  event(2, 'tool/call', { callId: 'c', name: 'bash', arguments: '{"command":"git status"}' });
  await wait(() => env.tasks.board()[0].actions.length === 1);

  const [card] = env.tasks.board();
  assert.deepEqual([card.number, card.title, card.worker, card.session, card.status, card.state], [1, 'релиз', 'Codex', 'ведущий1', 'active', 'работает']);
  assert.equal(card.actions[0].title, '$ git status');
  assert.ok(Math.abs(Date.now() - card.startedAt) < 60_000);

  event(3, 'turn/end', { reason: { kind: 'aborted' } });
  await wait(() => env.tasks.board()[0].state !== 'работает');
  assert.equal(env.tasks.board()[0].state, 'ждёт');
  env.background.working = true;
  assert.equal(env.tasks.board()[0].state, 'ждёт подагентов и команды');
  env.host.waiting = true;
  assert.equal(env.tasks.board()[0].state, 'ждёт команду на Mac');

  await env.main('task_stop', { task: task.id });
  assert.deepEqual([env.tasks.board()[0].status, env.tasks.board()[0].state, env.tasks.board()[0].actions], ['stopped', 'остановлена', []]);
});
