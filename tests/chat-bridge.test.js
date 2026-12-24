import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { test } from 'node:test';

import { ChatBridge, EMPTY_CHAT } from '../src/chat-bridge.js';

const wait = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 2); }); };

/** Поддельная сессия DSH: журнал событий, follow со снимком и отсев повторных requestId. */
class FakeSessions extends EventEmitter {
  log = [];
  created = 0;
  cancelled = 0;
  broken = false;

  append(type, data) {
    const event = { seq: this.log.length, type, data };
    this.log.push(event);
    this.emit('event', event);
  }

  async create() { this.created += 1; return { sessionId: 's1' }; }

  async rename() {}

  cancel() { this.cancelled += 1; }

  async prompt({ requestId, content }) {
    if (this.broken) throw new Error('нет модели');
    if (this.log.some(({ data }) => data.source?.rpcId === requestId)) return;
    this.append('turn/start', {});
    this.append('user/message', { source: { kind: 'user', rpcId: requestId }, content });
  }

  async* follow(request, signal) {
    const live = on(this, 'event', { signal });
    yield { type: 'snapshot', cursor: this.log.length - 1, records: this.log.map((event) => ({ type: 'event', event })) };
    for await (const [event] of live) yield { type: 'event', event };
  }

  answer(text) {
    this.append('assistant/message', { message: { content: [{ type: 'reasoning', text: 'мысли' }, { type: 'text', text }] } });
    this.append('turn/end', { reason: { kind: 'completed' } });
  }
}

class FakeTelegram extends EventEmitter {
  sent = [];
  reactions = [];
  typings = 0;
  pending = [];

  write(id, text) { this.pending.push({ id, message: { message_id: id * 10, text } }); this.emit('update'); }

  async* updates(offset, signal) {
    let next = offset;
    while (!signal.aborted) {
      const update = this.pending.find(({ id }) => id >= next);
      if (update) { next = update.id + 1; yield update; } else await new Promise((resolve) => { setTimeout(resolve, 2); });
    }
  }

  async send(text) { this.sent.push(text); }

  async react(id) { this.reactions.push(id); }

  async typing() { this.typings += 1; }
}

function setup(t, sessions = new FakeSessions(), saved = { ...EMPTY_CHAT }) {
  const telegram = new FakeTelegram();
  const stop = new AbortController();
  const env = { sessions, telegram, saved, stop: () => stop.abort() };
  const bridge = new ChatBridge({ sessions, telegram, state: saved, save: (state) => { env.saved = state; }, cwd: '/w', retryDelayMs: 1 });
  env.done = bridge.run(stop.signal);
  t.after(async () => { stop.abort(); await env.done; });
  return env;
}

test('сообщение из Telegram получает 👀, «печатает» и ответ', async (t) => {
  const { sessions, telegram } = setup(t);
  telegram.write(1, 'привет');
  await wait(() => telegram.reactions.length === 1);
  assert.deepEqual(telegram.reactions, [10]);
  assert.equal(telegram.typings, 1);
  sessions.answer('здравствуй');
  await wait(() => telegram.sent.length === 1);
  assert.deepEqual(telegram.sent, ['здравствуй']);
});

test('разговор из Desktop виден в Telegram, служебный контекст нет', async (t) => {
  const env = setup(t);
  await wait(() => env.saved.lastSeq !== null);
  env.sessions.append('user/message', { source: { kind: 'user', rpcId: 'из-браузера' }, content: [{ type: 'text', text: 'вопрос' }] });
  env.sessions.append('user/message', { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'время' }] });
  env.sessions.answer('ответ');
  await wait(() => env.telegram.sent.length === 2);
  assert.deepEqual(env.telegram.sent, ['🖥 вопрос', 'ответ']);
  assert.deepEqual(env.telegram.reactions, []);
});

test('после перезапуска досылается пропущенное и ничего не повторяется', async (t) => {
  const first = setup(t);
  first.telegram.write(1, 'привет');
  await wait(() => first.telegram.reactions.length === 1);
  first.stop();
  await first.done;
  first.sessions.answer('пока бота не было');

  const second = setup(t, first.sessions, { ...first.saved, nextUpdate: 1 });
  second.telegram.write(1, 'привет');
  await wait(() => second.telegram.sent.length === 1 && second.saved.nextUpdate === 2);
  assert.deepEqual(second.telegram.sent, ['пока бота не было']);
  assert.deepEqual(second.telegram.reactions, []);
  assert.equal(second.sessions.created, 1);
});

test('ошибка и прерывание ответа видны', async (t) => {
  const env = setup(t);
  await wait(() => env.saved.lastSeq !== null);
  env.sessions.append('turn/end', { reason: { kind: 'error', error: { message: 'лимит' } } });
  env.sessions.append('turn/end', { reason: { kind: 'aborted' } });
  env.sessions.append('turn/end', { reason: { kind: 'interrupted' } });
  await wait(() => env.telegram.sent.length === 3);
  assert.match(env.telegram.sent[0], /лимит/);
  assert.match(env.telegram.sent[1], /прерван/);
  assert.match(env.telegram.sent[2], /перезапустился/);
});

test('команды работают без модели', async (t) => {
  const { sessions, telegram } = setup(t);
  sessions.broken = true;
  telegram.write(1, '/status');
  telegram.write(2, '/heal');
  telegram.write(3, 'вопрос');
  await wait(() => telegram.sent.length === 3);
  assert.deepEqual(telegram.sent.slice(0, 2), ['Свободен.', 'Сейчас нечего прерывать.']);
  assert.match(telegram.sent[2], /нет модели/);
  sessions.append('turn/start', {});
  await wait(() => telegram.typings === 1);
  telegram.write(4, '/heal');
  await wait(() => sessions.cancelled === 1);
});
