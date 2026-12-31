import assert from 'node:assert/strict';
import { EventEmitter, on } from 'node:events';
import { test } from 'node:test';

import { COMPUTER_REASON } from '../src/codex-guard.js';
import { ChatBridge, EMPTY_CHAT } from '../src/chat-bridge.js';

const wait = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 2); }); };

/** Поддельная сессия DSH: журнал событий, follow со снимком и отсев повторных requestId. */
class FakeSessions extends EventEmitter {
  log = [];
  created = 0;
  cancelled = 0;
  broken = false;
  follows = 0;
  disconnect = new AbortController();

  append(type, data) {
    const event = { seq: this.log.length, type, data };
    this.log.push(event);
    this.emit('event', event);
  }

  async create() { this.created += 1; return { sessionId: 's1' }; }

  async rename() {}

  cancel() { this.cancelled += 1; }

  async prompt({ requestId, content }) {
    this.onPrompt?.();
    if (this.broken) throw new Error('нет модели');
    if (this.log.some(({ data }) => data.source?.rpcId === requestId)) return;
    this.append('turn/start', {});
    this.append('user/message', { source: { kind: 'user', rpcId: requestId }, content });
  }

  page(end, size) {
    const start = Math.max(0, end - size);
    return { records: this.log.slice(start, end).map((event) => ({ type: 'event', event })), hasMore: start > 0 };
  }

  async events({ beforeSeq, maxMessages }) { return this.page(beforeSeq, maxMessages); }

  async* follow({ maxMessages }, signal) {
    this.follows += 1;
    const live = on(this, 'event', { signal: AbortSignal.any([signal, this.disconnect.signal]) });
    yield { type: 'snapshot', cursor: this.log.length - 1, ...this.page(this.log.length, maxMessages) };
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
  emojis = [];
  typings = 0;
  removed = 0;
  pending = [];

  write(id, text, date = 100 + id) { this.pending.push({ id, message: { message_id: id * 10, text, date } }); this.emit('update'); }

  attach(id, message) { this.pending.push({ id, message: { message_id: id * 10, date: 100 + id, ...message } }); this.emit('update'); }

  async download(fileId) {
    if (fileId === 'нет') throw new Error('файл слишком большой');
    return Buffer.from(fileId);
  }

  async* updates(offset, signal) {
    let next = offset;
    while (!signal.aborted) {
      const update = this.pending.find(({ id }) => id >= next);
      if (update) { next = update.id + 1; yield update; } else await new Promise((resolve) => { setTimeout(resolve, 2); });
    }
  }

  press(id, text, buttons, index) {
    const markup = { inline_keyboard: buttons.map(({ label, data }) => [{ text: label, callback_data: data }]) };
    this.pending.push({ id, button: { id: `b${id}`, data: buttons[index].data, message: { message_id: 1, text, reply_markup: markup } } });
  }

  async send(text, signal, { buttons = [] } = {}) {
    if (this.refuse > 0) { this.refuse -= 1; throw new Error('бот заблокирован'); }
    await this.network;
    this.sent.push(text);
    this.buttons = buttons;
    return { message_id: this.sent.length, date: 100 };
  }

  async removeButtons() { this.removed += 1; }

  async acceptButton() {}

  async react(id, emoji = '👀') { this.reactions.push(id); this.emojis.push(emoji); }

  async typing() { this.typings += 1; }
}

function setup(t, sessions = new FakeSessions(), saved = { ...EMPTY_CHAT }, commands = {}, onEvent = () => {}) {
  const telegram = new FakeTelegram();
  const stop = new AbortController();
  const env = { sessions, telegram, saved, stop: () => stop.abort() };
  const bridge = new ChatBridge({ sessions, telegram, state: saved, save: (state) => { env.saved = state; }, cwd: '/w', commands, onEvent, tasks: { byNumber: (number) => { if (number !== '3') throw new Error(`Агент №${number} сейчас не работает`); return { number: 3, worker: 'codex', title: 'релиз' }; }, stopByNumber: (number) => { (env.stopped ??= []).push(number); return `⏹ Остановил №${number}`; }, mainReady() {}, seenByMain() {}, ofSession: (id) => (id === 'codex' ? { number: 3, worker: 'codex', title: 'релиз' } : undefined), tell: async (...args) => { (env.told ??= []).push(args); if (args[0] === 7) throw new Error('Агент №7 сейчас не работает'); return `Передал №${args[0]}`; }, ownerAnswer: async (...args) => { env.answered = args; if (args[2] === 'поздно') throw new Error('Такой активной задачи нет'); return 'Передал clodik дословно.'; } }, show: async (...args) => { env.shown = args; }, transcribe: async (audio) => { if (`${audio}` === 'шум') throw new Error('нет программы'); return `${audio}`.trim(); }, keepFile: (id, name) => `/mail/${id}/${name}`, decide: (...args) => { env.decided = args; return args[1] === 'once'; }, toClaude: (text) => { (env.claude ??= []).push(text); }, hear: (message) => { (env.heard ??= []).push(message); }, pressDream: async (id, key) => { if (key === 'keep') throw new Error('Память заполнена'); return `${key} ${id}`; }, holdTimeout: ({ timeout }) => { (env.held ??= []).push(timeout.id); }, retryDelayMs: 1 });
  env.bridge = bridge;
  env.done = bridge.run(stop.signal);
  t.after(async () => { stop.abort(); await env.done; });
  return env;
}

test('сообщение из Telegram получает 👀, «печатает» и ответ', async (t) => {
  const env = setup(t);
  const { sessions, telegram } = env;
  telegram.write(1, 'привет');
  await wait(() => telegram.typings === 1);
  assert.deepEqual(env.shown, ['s1', '/w']);
  assert.deepEqual(telegram.reactions, [10]);
  assert.equal(telegram.typings, 1);
  sessions.answer('здравствуй');
  await wait(() => telegram.sent.length === 1);
  assert.deepEqual(telegram.sent, ['здравствуй']);
});

test('👀 появляется сразу, даже если DSH ещё не взял сообщение', async (t) => {
  const { sessions, telegram } = setup(t);
  const taken = Promise.withResolvers();
  const { prompt } = sessions;
  sessions.prompt = async (request) => { await taken.promise; return prompt.call(sessions, request); };
  telegram.write(1, 'привет');
  await wait(() => telegram.reactions.length === 1);
  assert.equal(sessions.log.length, 0);
  taken.resolve();
  await wait(() => sessions.log.length === 2);
  assert.deepEqual(telegram.reactions, [10]);
});

test('картинка уходит в DSH вместе с подписью, сбой скачивания виден', async (t) => {
  const { sessions, telegram } = setup(t);
  telegram.attach(1, { photo: [{ file_id: 'мелкая' }, { file_id: 'крупная' }], caption: 'что тут?' });
  telegram.attach(2, { document: { file_id: 'файл', mime_type: 'image/png' } });
  telegram.attach(3, { photo: [{ file_id: 'нет' }] });
  telegram.attach(4, { sticker: {} });
  await wait(() => telegram.sent.length >= 2);
  const base64 = (text) => Buffer.from(text).toString('base64');
  assert.deepEqual(sessions.log.filter(({ type }) => type === 'user/message').map(({ data }) => data.content), [
    [{ type: 'image', mediaType: 'image/jpeg', data: base64('крупная') }, { type: 'text', text: 'что тут?\n\n📎 Файл от владельца: /mail/10/photo.jpg' }],
    [{ type: 'image', mediaType: 'image/png', data: base64('файл') }, { type: 'text', text: '📎 Файл от владельца: /mail/20/file' }],
  ]);
  assert.match(telegram.sent[0], /файл слишком большой/);
  assert.match(telegram.sent[1], /картинки/);
});

test('голосовое становится репликой, распознанный текст виден', async (t) => {
  const { sessions, telegram } = setup(t);
  telegram.attach(1, { voice: { file_id: 'сделай отчёт' } });
  await wait(() => telegram.emojis.length === 2);
  assert.deepEqual(telegram.emojis, ['✍', '👀']);
  telegram.attach(2, { voice: { file_id: ' ' } });
  telegram.attach(3, { voice: { file_id: 'шум' } });
  await wait(() => telegram.sent.length >= 3);
  assert.deepEqual(sessions.log.filter(({ type }) => type === 'user/message').map(({ data }) => data.content), [[{ type: 'text', text: 'сделай отчёт' }]]);
  assert.deepEqual(telegram.sent, ['🎤 сделай отчёт', 'В голосовом не слышно речи.', 'Не смог разобрать голосовое: нет программы']);
});

test('разговор из Desktop виден в Telegram, служебный контекст нет', async (t) => {
  const env = setup(t);
  await wait(() => env.sessions.follows === 1);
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
  await wait(() => first.telegram.typings === 1);
  first.stop();
  await first.done;
  first.sessions.answer('пока бота не было');

  const second = setup(t, first.sessions, { ...first.saved, nextUpdate: 1 });
  second.telegram.write(1, 'привет');
  await wait(() => second.telegram.sent.length === 1 && second.saved.nextUpdate === 2);
  assert.deepEqual(second.telegram.sent, ['пока бота не было']);
  assert.equal(second.sessions.created, 1);
});

test('ошибка и прерывание ответа видны', async (t) => {
  const env = setup(t);
  await wait(() => env.sessions.follows === 1);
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
  assert.deepEqual(telegram.sent.slice(0, 2), ['Свободен.', 'Сейчас нечего прерывать. Агента прерывает /heal с его номером из /agents.']);
  assert.match(telegram.sent[2], /нет модели/);
  sessions.append('turn/start', {});
  await wait(() => telegram.typings === 1);
  telegram.write(4, '/heal');
  await wait(() => sessions.cancelled === 1);
});

test('пропущенное длиннее одной страницы досылается целиком', async (t) => {
  const sessions = new FakeSessions();
  for (let i = 0; i < 450; i += 1) sessions.append('assistant/message', { message: { content: [{ type: 'text', text: `${i}` }] } });
  const { telegram } = setup(t, sessions, { ...EMPTY_CHAT, sessionId: 's1', preset: 'dsh-agent-main', lastSeq: 9 });
  await wait(() => telegram.sent.length >= 440);
  assert.deepEqual(telegram.sent, Array.from({ length: 440 }, (_, i) => `${i + 10}`));
});

test('«печатает» гаснет после ответа', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { sessions, telegram } = setup(t);
  telegram.write(1, 'привет');
  await wait(() => telegram.typings === 1);
  t.mock.timers.tick(4000);
  assert.equal(telegram.typings, 2);
  sessions.answer('готово');
  telegram.write(2, '/status');
  await wait(() => telegram.sent.includes('Свободен.'));
  t.mock.timers.tick(20000);
  assert.equal(telegram.typings, 2);
});

test('обновление считается принятым только после передачи в DSH', async (t) => {
  const env = setup(t);
  let during;
  env.sessions.onPrompt = () => { during = env.saved.nextUpdate; };
  env.telegram.write(5, 'привет');
  await wait(() => env.saved.nextUpdate === 6);
  assert.equal(during, 0);
});

test('чат переживает обрыв чтения, отказ Telegram и сбой при создании', async (t) => {
  const sessions = new FakeSessions();
  const create = sessions.create.bind(sessions);
  sessions.create = async () => { sessions.create = create; throw new Error('ещё не готов'); };
  sessions.rename = async () => { throw new Error('нельзя'); };
  const { telegram } = setup(t, sessions);
  await wait(() => sessions.follows === 1);
  const { disconnect } = sessions;
  sessions.disconnect = new AbortController();
  disconnect.abort();
  await wait(() => sessions.follows === 2);
  telegram.refuse = 1;
  sessions.answer('дошло');
  telegram.write(1, '/status');
  await wait(() => telegram.sent.length === 2);
  assert.deepEqual(telegram.sent.toSorted(), ['Свободен.', 'дошло']);
});

const AGENT = {
  session: {
    id: 's1',
    snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', arguments: '{"command":"rm x"}' }] } } }],
  },
};
const never = () => new Promise(() => {});

async function busy(t) {
  const env = setup(t);
  env.telegram.write(1, 'сделай');
  await wait(() => env.telegram.typings === 1);
  return env;
}

test('разрешение даёт только кнопка, владелец видит команду', async (t) => {
  const { bridge, telegram, sessions } = await busy(t);
  const decision = bridge.approve({ agent: AGENT, toolName: 'bash', callId: 'c1', reason: 'надо' }, never);
  await wait(() => telegram.sent.length === 1);
  assert.match(telegram.sent[0], /bash[\s\S]*надо[\s\S]*rm x/);
  const { buttons } = telegram;
  telegram.write(2, 'да');
  await wait(() => sessions.log.some(({ data }) => data.source?.rpcId === 'tg-2-20'));
  telegram.press(3, '', buttons, 0);
  assert.equal(await decision, 'allowed-once');
  assert.equal(telegram.removed, 1);
  assert.equal(telegram.typings, 2);

  telegram.press(4, '', buttons, 0);
  await wait(() => telegram.sent.length === 2);
  assert.match(telegram.sent[1], /уже закрыт/);
});

test('на вопросы отвечают кнопкой и текстом, поздняя кнопка уходит репликой', async (t) => {
  const { bridge, telegram, sessions } = await busy(t);
  const questions = [{ id: 'a', question: 'Цвет?', options: [{ label: 'красный' }, { label: 'синий', description: 'как небо' }] }, { id: 'b', question: 'Имя?' }];
  const answer = bridge.answer({ agent: AGENT, questions }, never);
  await wait(() => telegram.sent.length === 1);
  const { buttons } = telegram;
  telegram.press(2, 'Цвет?', buttons, 1);
  await wait(() => telegram.sent.length === 2);
  telegram.write(3, 'Вася');
  assert.deepEqual(await answer, { answers: [{ id: 'a', selected: ['синий'] }, { id: 'b', selected: [], custom: 'Вася' }] });

  telegram.press(4, 'Цвет?', buttons, 0);
  await wait(() => sessions.log.some(({ data }) => /«Цвет\?»: красный/.test(data.content?.[0].text)));
});

test('ответ из Desktop закрывает вопрос в Telegram, закрытый Desktop не мешает', async (t) => {
  const { bridge, telegram } = await busy(t);
  const desktop = Promise.withResolvers();
  const request = { agent: AGENT, toolName: 'bash' };
  const first = bridge.approve(request, () => desktop.promise);
  await wait(() => telegram.sent.length === 1);
  desktop.resolve('rejected');
  assert.equal(await first, 'rejected');
  assert.equal(request.signal.aborted, true);
  await wait(() => telegram.removed === 1 && telegram.typings === 2);

  const second = bridge.approve({ agent: AGENT, toolName: 'bash', callId: 'c1' }, async () => 'unavailable');
  await wait(() => telegram.sent.length === 2);
  telegram.press(2, '', telegram.buttons, 1);
  assert.equal(await second, 'rejected');
});

test('без видимой команды кнопки «Разрешить» нет', async (t) => {
  const { bridge, telegram } = await busy(t);
  const long = { session: { ...AGENT.session, snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', arguments: 'я'.repeat(20_000) }] } } }] } };
  for (const [index, request] of [{ agent: AGENT, callId: 'c1:ptc:1' }, { agent: long, callId: 'c1' }].entries()) {
    const decision = bridge.approve({ ...request, toolName: 'bash' }, never);
    await wait(() => telegram.sent.length === index + 1);
    assert.match(telegram.sent[index], /только в Desktop/);
    assert.deepEqual(telegram.buttons.map(({ label }) => label), ['Отклонить']);
    telegram.press(index + 2, '', telegram.buttons, 0);
    assert.equal(await decision, 'rejected');
  }
});

test('отказ Telegram и остановка бота оставляют вопрос в Desktop', async (t) => {
  const env = await busy(t);
  const desktop = Promise.withResolvers();
  env.telegram.refuse = 1;
  const refused = env.bridge.approve({ agent: AGENT, toolName: 'bash' }, () => desktop.promise);
  const request = { agent: AGENT, toolName: 'bash' };
  await wait(() => env.telegram.refuse === 0);
  const stopped = env.bridge.approve(request, () => desktop.promise);
  await wait(() => env.telegram.sent.length === 1);
  env.stop();
  await env.done;
  assert.equal(request.signal.aborted, false);
  desktop.resolve('allowed-once');
  assert.deepEqual(await Promise.all([refused, stopped]), ['allowed-once', 'allowed-once']);
  env.telegram.refuse = 1;
  assert.equal(await env.bridge.approve({ agent: AGENT, toolName: 'bash' }, async () => 'unavailable'), 'unavailable');
});

test('реплика, написанная до показа вопроса, не становится ответом', async (t) => {
  const { bridge, telegram, sessions } = await busy(t);
  const network = Promise.withResolvers();
  telegram.network = network.promise;
  const answer = bridge.answer({ agent: AGENT, questions: [{ id: 'a', question: 'Удалить?' }] }, never);
  telegram.write(2, 'пока сети нет', 90);
  await wait(() => sessions.log.some(({ data }) => data.source?.rpcId === 'tg-2-20'));
  network.resolve();
  await wait(() => telegram.sent.length === 1);
  telegram.write(3, 'написано раньше вопроса', 99);
  await wait(() => sessions.log.some(({ data }) => data.source?.rpcId === 'tg-3-30'));
  telegram.write(4, 'да');
  assert.equal((await answer).answers[0].custom, 'да');
});

test('вопросы чужих сессий остаются в Desktop', async (t) => {
  const { bridge, telegram } = await busy(t);
  assert.equal(await bridge.approve({ agent: { session: { id: 'другая' } } }, async () => 'rejected'), 'rejected');
  assert.equal(telegram.sent.length, 0);
});

test('события задач приходят без пометки, команды плагина без модели, старый разговор заменяется', async (t) => {
  const sessions = new FakeSessions();
  const env = setup(t, sessions, { ...EMPTY_CHAT, sessionId: 'старая', lastSeq: 50 }, { '/tasks': () => 'задач нет' });
  await wait(() => sessions.follows === 1);
  assert.equal(env.saved.sessionId, 's1');
  await sessions.prompt({ requestId: 'event-1', content: [{ type: 'text', text: '❓ вопрос' }] });
  env.telegram.write(1, '/tasks');
  await wait(() => env.telegram.sent.length === 2);
  assert.deepEqual(env.telegram.sent.toSorted(), ['задач нет', '❓ вопрос'].toSorted());
});

test('кнопка команды на Mac доходит до решения, закрытая сообщает об этом', async (t) => {
  const env = setup(t);
  const buttons = [{ label: 'Разрешить', data: 'host:ab12cd34:once' }, { label: 'Нет', data: 'host:ab12cd34:reject' }];
  env.telegram.press(1, 'x', buttons, 0);
  await wait(() => env.decided);
  assert.deepEqual(env.decided, ['ab12cd34', 'once']);
  env.telegram.press(2, 'x', buttons, 1);
  await wait(() => env.telegram.sent.length === 1);
  assert.deepEqual(env.telegram.sent, ['Этот запрос уже закрыт.']);
});

test('реплай на вопрос по задаче уходит в неё, обычный реплай главному', async (t) => {
  const env = setup(t);
  const { sessions, telegram } = env;
  const bot = { is_bot: true };
  const start = { from: bot, text: '❓ Вопрос по задаче «релиз (3)» (0a1b2c3d)\n\nА или Б?' };
  const end = { from: bot, text: 'хвост длинного вопроса\n\n↩️ Ответ реплаем в Telegram уйдёт дословно, минуя помощника (0a1b2c3d)' };
  telegram.attach(1, { text: ' Б, *позже* ', reply_to_message: start });
  await wait(() => telegram.sent.length === 1);
  assert.deepEqual(env.answered, ['0a1b2c3d', start.text, ' Б, *позже* ']);
  telegram.attach(2, { voice: { file_id: 'голосом' }, reply_to_message: end });
  await wait(() => telegram.sent.length === 3);
  assert.deepEqual(env.answered, ['0a1b2c3d', 'хвост длинного вопроса', 'голосом']);
  telegram.attach(3, { text: 'поздно', reply_to_message: start });
  await wait(() => telegram.sent.length === 4);
  assert.match(telegram.sent[3], /Не передал: Такой активной задачи нет/);
  assert.equal(sessions.log.length, 0);
  telegram.attach(4, { text: 'а это главному', reply_to_message: { from: bot, text: 'ответ помощника' } });
  telegram.attach(5, { text: 'и это', reply_to_message: { from: { is_bot: false }, text: start.text } });
  await wait(() => sessions.log.length === 4);
});

test('команда получает параметр, её ошибка видна, события сессии видит плагин', async (t) => {
  const turns = [];
  const commands = { '/brain': async (name) => { if (name === 'x') throw new Error('Нет модели x'); return `модель ${name}`; } };
  const { sessions, telegram } = setup(t, undefined, undefined, commands, ({ type, data }) => { if (type === 'turn/end') turns.push(data.reason.kind); });
  telegram.write(1, '/brain');
  telegram.write(2, '/brain  codex/gpt 5');
  telegram.write(3, '/brain x');
  await wait(() => telegram.sent.length === 3);
  assert.deepEqual(telegram.sent, ['модель undefined', 'модель codex/gpt 5', 'Не получилось: Нет модели x']);
  telegram.write(4, '/неизвестная команда');
  await wait(() => sessions.log.length === 2);
  sessions.append('turn/end', { reason: { kind: 'error', error: { message: 'лимит' } } });
  sessions.append('turn/end', { reason: { kind: 'completed' } });
  await wait(() => turns.length === 2);
  assert.deepEqual(turns, ['error', 'completed']);
});

test('реплай на сообщение Claude уходит ему, многострочная команда не теряется', async (t) => {
  const passed = [];
  const { sessions, telegram } = setup(t, undefined, undefined, { '/claude': (text) => { passed.push(text); return 'передал'; } });
  telegram.write(1, '/claude раз\nдва');
  telegram.attach(2, { text: 'да, пушь', reply_to_message: { from: { is_bot: true }, text: '💬 Claude: готово' } });
  await wait(() => passed.length === 2);
  assert.deepEqual(passed, ['раз\nдва', 'да, пушь']);
  assert.equal(sessions.log.filter(({ text }) => /пушь/.test(text ?? '')).length, 0);
});

test('/3 и реплай на слова агента уходят ему дословно, минуя помощника', async (t) => {
  const env = setup(t);
  const { telegram, sessions } = env;
  const reply = (text) => ({ from: { is_bot: true }, text });
  telegram.write(1, '/3 проверь\nещё раз');
  telegram.attach(2, { text: 'да', reply_to_message: reply('🤖 №3 Codex «релиз»\n\nделать?') });
  telegram.attach(3, { voice: { file_id: 'голосом' }, reply_to_message: reply('хвост длинного ответа\n\n↩️ Ответ реплаем уйдёт прямо ему (№3)') });
  telegram.write(4, '/7 эй');
  telegram.write(5, '/3');
  telegram.write(6, '/clodik почини тесты');
  await wait(() => sessions.log.some(({ data }) => data.source?.rpcId === 'tg-6-60'));
  assert.deepEqual(env.told, [[3, 'проверь\nещё раз'], [3, 'да'], [3, 'голосом'], [7, 'эй'], [3, undefined]]);
  assert.ok(telegram.sent.includes('Не передал: Агент №7 сейчас не работает'));
  const prompts = sessions.log.filter(({ type }) => type === 'user/message');
  assert.deepEqual(prompts.map(({ data }) => data.content[0].text), ['/clodik почини тесты']);
});

test('разрешение для Codex спрашивается в Telegram с его номером', async (t) => {
  const { bridge, telegram } = await busy(t);
  const agent = { session: { id: 'codex', snapshotEvents: AGENT.session.snapshotEvents } };
  const decision = bridge.approve({ agent, toolName: 'bash', callId: 'c1', reason: 'надо' }, never);
  await wait(() => telegram.sent.length === 1);
  assert.match(telegram.sent[0], /№3 Codex «релиз»\. Разрешить bash\?[^]*rm x/);
  telegram.press(3, '', telegram.buttons, 1);
  assert.equal(await decision, 'rejected');

  const computer = bridge.approve({ agent, toolName: 'cua_run_code', callId: 'c1', reason: COMPUTER_REASON }, never);
  await wait(() => telegram.sent.length === 2);
  assert.equal(telegram.buttons[0].label, 'Разрешить на всю задачу');
  telegram.press(4, '', telegram.buttons, 0);
  assert.equal(await computer, 'allowed-once');
});

test('«Стоп» под списком агентов переспрашивает и останавливает', async (t) => {
  const buttons = [{ label: '⏹ Стоп №3 релиз', data: 'stop:3' }, { label: '⏹ Стоп №7 старый', data: 'stop:7' }];
  const env = setup(t, undefined, undefined, { '/agents': () => ({ text: 'работают', buttons }) });
  const { telegram } = env;
  telegram.write(1, '/agents');
  await wait(() => telegram.sent.length === 1);
  assert.deepEqual(telegram.buttons, buttons);
  telegram.press(2, 'работают', buttons, 0);
  await wait(() => telegram.sent.length === 2);
  assert.match(telegram.sent[1], /Остановить №3 Codex «релиз»\?/);
  assert.equal(env.stopped, undefined);
  telegram.press(3, '', telegram.buttons, 0);
  await wait(() => telegram.sent.length === 3);
  assert.deepEqual(env.stopped, ['3']);
  telegram.press(4, 'работают', buttons, 1);
  await wait(() => telegram.sent.length === 4);
  assert.equal(telegram.sent[3], 'Агент №7 сейчас не работает');
});

test('вопрос со сроком ждёт владельца, чужой вопрос не трогаем', async (t) => {
  const env = setup(t);
  const questions = [{ id: 'q', question: 'Открыть Safari?', options: [{ label: 'Allow for this session' }, { label: 'Deny' }], intent: { kind: 'approval' } }];
  const ask = (id) => env.bridge.answer({ agent: { session: { id } }, questions, timeout: { id: `срок-${id}` } }, async () => 'Desktop');
  assert.equal(await ask('чужой'), 'Desktop');
  await ask('codex');
  assert.deepEqual(env.held, ['срок-codex']);
});

test('вопросы и разрешения Codex видны в Desktop, и ответить можно там', async (t) => {
  const { bridge, telegram } = setup(t);
  const command = `echo ${'х'.repeat(12_000)}`;
  const call = { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', arguments: command }] } } };
  const agent = { session: { id: 'codex', snapshotEvents: () => [call] } };
  const never = () => new Promise(() => {});
  const { questions } = bridge;

  const allowed = bridge.approve({ agent, toolName: 'bash', callId: 'c1' }, never);
  await wait(() => telegram.sent.length === 1);
  const [approval] = questions.pending();
  // С телефона длинное не разрешить, а в Desktop оно видно целиком.
  assert.deepEqual(telegram.buttons.map(({ label }) => label), ['Отклонить']);
  assert.ok(approval.text.includes('№3 Codex') && approval.text.includes(command));
  assert.equal(approval.custom, false);
  questions.decide({ id: approval.id, text: 'да' });
  questions.decide({ id: approval.id, key: 'Чего-то ещё' });
  assert.equal(questions.pending().length, 1);
  questions.decide({ id: approval.id, key: 'Разрешить один раз' });
  assert.equal(await allowed, 'allowed-once');

  const hidden = bridge.approve({ agent, toolName: 'bash', callId: 'нет' }, never);
  await wait(() => questions.pending().length === 1);
  assert.deepEqual(questions.pending()[0].options.map(({ key }) => key), ['Отклонить']);
  questions.decide({ id: questions.pending()[0].id, key: 'Отклонить' });
  assert.equal(await hidden, 'rejected');

  const answer = bridge.answer({ agent, questions: [{ id: 'a', question: 'Какая ветка?', options: [{ label: 'main' }] }] }, never);
  await wait(() => questions.pending().length === 1);
  assert.equal(questions.pending()[0].custom, true);
  questions.decide({ id: questions.pending()[0].id, text: 'dev' });
  assert.deepEqual(await answer, { answers: [{ id: 'a', selected: [], custom: 'dev' }] });
  await wait(() => questions.pending().length === 0);
});

test('файл уходит по подписи и реплаю: помощнику, Claude, агенту, в задачу', async (t) => {
  const passed = [];
  const env = setup(t, undefined, undefined, { '/claude': (text) => { passed.push(text); return 'Передал'; } });
  const { sessions, telegram } = env;
  const log = { document: { file_id: 'лог', file_name: 'run.log', mime_type: 'text/plain' } };
  telegram.attach(1, { ...log, caption: 'разберись' });
  await wait(() => sessions.log.length === 2);
  assert.deepEqual(sessions.log[1].data.content, [{ type: 'text', text: 'разберись\n\n📎 Файл от владельца: /mail/10/run.log' }]);

  telegram.attach(2, { photo: [{ file_id: 'раз' }], caption: '/claude глянь', media_group_id: 'а' });
  telegram.attach(3, { video: { file_id: 'два' }, media_group_id: 'а' });
  telegram.attach(4, { ...log, caption: '/3 почини' });
  telegram.attach(5, { ...log, reply_to_message: { from: { is_bot: true }, text: '💬 Claude: пришли лог' } });
  telegram.attach(6, { ...log, caption: 'вот', reply_to_message: { from: { is_bot: true }, text: '❓ Вопрос по задаче «релиз» (0a1b2c3d)\n\nГде лог?' } });
  telegram.attach(7, { document: { file_id: 'архив', file_name: 'a.zip', file_size: 20_000_001 } });
  await wait(() => telegram.sent.length === 6);
  assert.deepEqual(passed, ['глянь\n\n📎 Файл от владельца: /mail/20/photo.jpg', '📎 Файл от владельца: /mail/30/video.mp4', '📎 Файл от владельца: /mail/50/run.log']);
  assert.deepEqual(env.told, [[3, 'почини\n\n📎 Файл от владельца: /mail/40/run.log']]);
  assert.equal(env.answered[2], 'вот\n\n📎 Файл от владельца: /mail/60/run.log');
  assert.match(telegram.sent[5], /a\.zip больше 20 МБ/);
  telegram.attach(8, { photo: [{ file_id: 'другой' }], media_group_id: 'б' });
  await wait(() => sessions.log.length === 4);
});

test('последние слова помощника уходят Claude, только если писал он', async (t) => {
  const env = setup(t);
  await wait(() => env.sessions.follows === 1);
  const hear = (id) => env.sessions.prompt({ requestId: id, content: [{ type: 'text', text: 'вопрос' }] });
  await hear('event-claude-1');
  env.sessions.append('assistant/message', { message: { content: [{ type: 'text', text: 'смотрю' }] } });
  env.sessions.answer('идут две задачи');
  await hear('event-2');
  env.sessions.answer('это владельцу');
  await wait(() => env.telegram.sent.includes('это владельцу'));
  assert.deepEqual(env.claude, ['идут две задачи']);
});

test('вопрос плагина закрывает кнопка, а не текст', async (t) => {
  const env = setup(t);
  const answer = env.bridge.questions.confirm('передать?', ['Передать', 'Отклонить'], new AbortController().signal);
  await wait(() => env.telegram.sent.length === 1);
  assert.equal(env.bridge.questions.takeText({ text: 'да', date: 1e9 }), false);
  const [{ id }] = env.bridge.questions.pending();
  env.bridge.questions.decide({ id, key: 'Передать' });
  assert.equal(await answer, 'Передать');
});

test('каждое сообщение разговора уходит в ночной разбор с настоящим автором', async (t) => {
  const env = setup(t);
  const { sessions, telegram } = env;
  telegram.write(1, 'привет');
  await wait(() => sessions.log.length === 2);
  sessions.answer('здравствуй');
  sessions.append('user/message', { source: { kind: 'user', rpcId: 'event-1' }, content: [{ type: 'text', text: '✅ готово' }] });
  await env.bridge.sayForOwner('dream-7', 'поручение');
  await wait(() => env.heard?.length === 4);
  assert.deepEqual(env.heard.map(({ from, to, text }) => [from, to, text]), [
    ['Ты', 'Помощник', 'привет'], ['Помощник', 'Ты', 'здравствуй'], ['Плагин', 'Помощник', '✅ готово'], ['Ты', 'Помощник', 'поручение'],
  ]);
});

test('кнопка под напоминанием отвечает владельцу, отказ тоже виден', async (t) => {
  const { telegram } = setup(t);
  const buttons = [{ label: '✅', data: 'dream:7:done' }, { label: '📌', data: 'dream:8:keep' }];
  telegram.press(1, 'Напоминаю', buttons, 0);
  telegram.press(2, 'Напоминаю', buttons, 1);
  await wait(() => telegram.sent.length === 2);
  assert.deepEqual(telegram.sent, ['done 7', 'Не получилось: Память заполнена']);
});
