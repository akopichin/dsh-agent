import { setTimeout as sleep } from 'node:timers/promises';

import { OWNER } from './claude-journal.js';
import { CLAUDE_MARK } from './mailbox.js';
import { OwnerQuestions } from './owner-questions.js';
import { askedBy } from './store.js';
import { agentName, eventIdOf } from './tasks.js';

const TELEGRAM_REQUEST = /^tg-/;
/** Id задачи стоит в начале и в конце вопроса: длинный вопрос Telegram получает частями. */
const TASK_QUESTION = /^❓ Вопрос по задаче .*\(([\da-f]{8})\)$|^↩️ .*\(([\da-f]{8})\)$/m;
const COMMAND = /^(\/\w+)(?:\s+(\S[^]*))?$/;
const AGENT_REPLY = /^🤖 №(\d+) |^↩️ .*\(№(\d+)\)$/m;
const AGENT_COMMAND = /^\/(\d+)$/;
const HOST_BUTTON = /^host:([\da-f]+):(\w+)$/;
const STOP_BUTTON = /^stop:(\d+)(:yes)?$/;
const DREAM_BUTTON = /^dream:(\d+):(\w+)$/;
const MAIN_PRESET = 'dsh-agent-main';
// Telegram гасит «печатает…» через 5 секунд.
const TYPING_EVERY_MS = 4000;
const PAGE_MESSAGES = 200;
// Ограничение Telegram для ботов.
const DOWNLOAD_LIMIT = 20_000_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const HELPER = 'Помощник';
const PLUGIN = 'Плагин';

/** Чем закончился ответ, если не обычным образом. */
const TURN_NOTICES = {
  error: ({ error }) => `⚠️ Ответ не получился: ${error.message}`,
  aborted: () => '⏹ Ответ прерван.',
  interrupted: () => '⚠️ DSH перезапустился посреди ответа. Напиши «продолжай», если он ещё нужен.',
  blocked: () => '⚠️ DSH не принял сообщение. Если разговор в архиве, верни его оттуда в Desktop.',
  'max-tokens': () => '⚠️ Ответ обрезан: модель дошла до предела длины.',
};

export const EMPTY_CHAT = { sessionId: null, preset: null, nextUpdate: 0, lastSeq: -1 };

/** Одна сессия DSH, в которую владелец пишет и из Desktop, и из Telegram. */
export class ChatBridge {
  #sessions;
  #telegram;
  #state;
  #save;
  #cwd;
  #commands;
  #onEvent;
  #tasks;
  #holdTimeout;
  #show;
  #transcribe;
  #decide;
  #keepFile;
  #album = {};
  /** Последние слова ответа, которого ждёт Claude. undefined: не ждёт. */
  #forClaude;
  #toClaude;
  #hear;
  #pressDream;
  #log;
  #retryDelayMs;
  #questions;
  #busy = false;
  #typing = null;
  #lastProblem = null;

  /**
   * state: содержимое EMPTY_CHAT, save(state) записывает его на диск.
   * show(sessionId, папка) добавляет разговор в список Desktop, повтор безвреден.
   * transcribe(звук, signal) возвращает текст голосового.
   * keepFile(номер сообщения, имя, данные) сохраняет присланный файл и возвращает путь.
   * decide(id, ответ) принимает решение по команде на Mac, false: вопрос уже закрыт.
   * tasks: получает seenByMain(id реплики), mainReady(), ownerAnswer(id задачи, вопрос, ответ), tell(номер, текст) и ofSession(id сессии).
   * hear({ from, to, text }) получает каждое сообщение этого разговора один раз.
   * pressDream(id записи, ключ) возвращает ответ на кнопку под напоминанием.
   * toClaude(текст) получает ответ помощника на сообщение Claude.
   * commands: { '/имя': (параметр) => текст ответа }, работают без модели.
   * onEvent(событие) получает новые события сессии.
   */
  constructor({ sessions, telegram, state, save, cwd, commands = {}, onEvent = () => {}, tasks, show = async () => {}, transcribe, keepFile, decide = () => false, toClaude = () => {}, hear = () => {}, pressDream, holdTimeout = () => {}, log = () => {}, retryDelayMs = 2000 }) {
    this.#sessions = sessions;
    this.#telegram = telegram;
    this.#questions = new OwnerQuestions(telegram);
    this.#state = state;
    this.#save = save;
    this.#cwd = cwd;
    this.#commands = commands;
    this.#onEvent = onEvent;
    this.#tasks = tasks;
    this.#show = show;
    this.#transcribe = transcribe;
    this.#decide = decide;
    this.#toClaude = toClaude;
    this.#hear = hear;
    this.#pressDream = pressDream;
    this.#holdTimeout = holdTimeout;
    this.#keepFile = keepFile;
    this.#log = log;
    this.#retryDelayMs = retryDelayMs;
  }

  /** Работает, пока не прервут signal. */
  async run(signal) {
    await this.#keep(signal, () => this.#createSession());
    await this.#keep(signal, () => this.#show(this.sessionId, this.#cwd));
    await Promise.all([
      this.#keep(signal, () => this.#fromTelegram(signal)),
      this.#keep(signal, () => this.#toTelegram(signal)),
    ]);
    this.#questions.close();
    this.#setBusy(false);
  }

  /** Повторяет работу после любого сбоя: чат не должен молча остановиться до перезапуска DSH. */
  async #keep(signal, work) {
    while (!signal.aborted) {
      try {
        await work();
        return;
      } catch (error) {
        if (signal.aborted) return;
        this.#problem(error.message);
        await sleep(this.#retryDelayMs, undefined, { signal }).catch(() => {});
      }
    }
  }

  /** Вопросы всех агентов, на которые можно ответить и в Desktop. */
  get questions() {
    return this.#questions;
  }

  get sessionId() {
    return this.#state.sessionId;
  }

  /** Агент просит разрешения. Сессии не помощника остаются в Desktop. */
  approve(request, next) {
    if (this.#owns(request)) return this.#pauseTyping(this.#questions.approve(request, next));
    const task = this.#tasks?.ofSession(request.agent?.session.id);
    return task ? this.#questions.approve(request, next, agentName(task)) : next();
  }

  /** Агент задал вопрос. */
  answer(request, next) {
    if (this.#owns(request)) return this.#pauseTyping(this.#questions.answer(request, next));
    const task = this.#tasks?.ofSession(request.agent?.session.id);
    if (!task) return next();
    // Вопросу о доступе к приложению DSH даёт 30 секунд: с телефона не успеть.
    if (request.timeout) this.#holdTimeout(request);
    return this.#questions.answer(request, next, agentName(task));
  }

  #owns({ agent }) {
    return agent?.session.id === this.#state.sessionId;
  }

  async #pauseTyping(reply) {
    this.#showTyping();
    try {
      return await reply;
    } finally {
      this.#showTyping();
    }
  }

  /** Набор инструментов сессии с историей не меняется, поэтому для нового набора нужен новый разговор. */
  async #createSession() {
    if (this.#state.preset === MAIN_PRESET) return;
    const { sessionId } = await this.#sessions.create({ cwd: this.#cwd, agentPreset: MAIN_PRESET });
    this.#update({ sessionId, preset: MAIN_PRESET, lastSeq: -1 });
    await this.#sessions.rename({ sessionId, title: 'Помощник' }).catch((error) => this.#problem(`имя разговора: ${error.message}`));
  }

  async #fromTelegram(signal) {
    for await (const { id, message, button } of this.#telegram.updates(this.#state.nextUpdate, signal)) {
      if (message) await this.#receive(id, message, signal);
      if (button) await this.#press(id, button, signal);
      this.#update({ nextUpdate: id + 1 });
    }
  }

  async #receive(updateId, message, signal) {
    // Сразу и без ожидания: пока помощник занят, сообщение может долго стоять в очереди DSH.
    const sound = message.voice ?? message.audio;
    const reacted = this.#telegram.react(message.message_id, sound ? '✍' : '👀');
    const { text } = message;
    const file = fileOf(message);
    if (file) return this.#receiveFile(updateId, message, file, signal);
    if (sound) return this.#receiveVoice(updateId, message, sound.file_id, reacted, signal);
    if (text === undefined) return this.#telegram.send('Понимаю текст, голосовые, картинки, видео и файлы.', signal);
    if (text === '/start') return this.#telegram.send('На связи. Пиши сюда или в DSH Desktop, это один разговор.', signal);
    if (text === '/status') return this.#telegram.send(this.#status(), signal);
    if (text === '/heal' && !this.#busy) return this.#telegram.send('Сейчас нечего прерывать. Агента прерывает /heal с его номером из /agents.', signal);
    // О прерванном ответе сообщит само событие turn/end.
    if (text === '/heal') return this.#sessions.cancel({ sessionId: this.#state.sessionId });
    if (await this.#takeCommand(text, signal) || await this.#answerTask(message, text, signal) || this.#questions.takeText(message)) return undefined;
    return this.#prompt(`tg-${updateId}-${message.message_id}`, [{ type: 'text', text }], signal);
  }

  /** false: это не команда и не сообщение агенту по номеру. */
  async #takeCommand(text, signal) {
    const [, command, argument] = COMMAND.exec(text) ?? [];
    const [, agent] = AGENT_COMMAND.exec(command ?? '') ?? [];
    if (agent) await this.#tellAgent(agent, argument, signal);
    else if (command && Object.hasOwn(this.#commands, command)) {
      const answer = await this.#runCommand(command, argument);
      // Ответ с кнопками: { text, buttons }.
      if (typeof answer === 'string') await this.#telegram.send(answer, signal);
      else await this.#telegram.send(answer.text, signal, { buttons: answer.buttons });
    } else return false;
    return true;
  }

  async #tellAgent(number, text, signal) {
    const result = await this.#tasks.tell(Number(number), text).catch((error) => `Не передал: ${error.message}`);
    await this.#telegram.send(result, signal);
  }

  async #runCommand(command, argument) {
    try {
      return await this.#commands[command](argument);
    } catch (error) {
      return `Не получилось: ${error.message}`;
    }
  }

  /** Реплай на вопрос по задаче уходит в неё, минуя главного. false: это обычное сообщение. */
  async #answerTask({ reply_to_message: question }, text, signal) {
    if (question?.from?.is_bot && question.text?.startsWith(CLAUDE_MARK)) {
      await this.#telegram.send(await this.#runCommand('/claude', text), signal);
      return true;
    }
    const [, agent, sameAgent] = (question?.from?.is_bot && AGENT_REPLY.exec(question.text ?? '')) || [];
    if (agent || sameAgent) {
      await this.#tellAgent(agent ?? sameAgent, text, signal);
      return true;
    }
    const [, first, last] = (question?.from?.is_bot && TASK_QUESTION.exec(question.text)) || [];
    if (!first && !last) return false;
    const result = await this.#tasks.ownerAnswer(first ?? last, question.text.replace(/\n*^↩️ .*$/m, ''), text).catch((error) => `Не передал: ${error.message}`);
    await this.#telegram.send(result, signal);
    return true;
  }

  /** Файл сохраняется на Mac, а его путь идёт вместе с подписью туда же, куда ушёл бы текст. Картинку помощник видит сам. */
  async #receiveFile(updateId, message, { fileId, name, size = 0, mediaType }, signal) {
    if (size > DOWNLOAD_LIMIT) return this.#telegram.send(`Файл ${name} больше 20 МБ, Telegram не отдаёт такие ботам. Раздели его или положи на Mac и пришли путь.`, signal);
    let data;
    let file;
    try {
      data = await this.#telegram.download(fileId, signal);
      file = this.#keepFile(message.message_id, name, data);
    } catch (error) {
      signal.throwIfAborted();
      return this.#telegram.send(`Не смог получить файл ${name}: ${error.message}`, signal);
    }
    const text = [this.#captionOf(message), `📎 Файл от владельца: ${file}`].filter(Boolean).join('\n\n');
    if (await this.#takeCommand(text, signal) || await this.#answerTask(message, text, signal)) return undefined;
    if (!mediaType && this.#questions.takeText({ ...message, text })) return undefined;
    const image = mediaType ? [{ type: 'image', mediaType, data: data.toString('base64') }] : [];
    return this.#prompt(`tg-${updateId}-${message.message_id}`, [...image, { type: 'text', text }], signal);
  }

  /** В альбоме подписан только первый файл, а адресат (/claude, /3) у всех общий. */
  #captionOf({ media_group_id: id, caption }) {
    if (caption) this.#album = { id, address: /^\/(claude|\d+)(?=\s|$)/.exec(caption)?.[0] };
    return caption ?? (id !== undefined && id === this.#album.id ? this.#album.address : undefined);
  }

  /** Распознанный текст показывается владельцу: ошибку распознавания должно быть видно. */
  async #receiveVoice(updateId, message, fileId, reacted, signal) {
    let text;
    this.#telegram.typing();
    try {
      text = await this.#transcribe(await this.#telegram.download(fileId, signal), signal);
    } catch (error) {
      signal.throwIfAborted();
      return this.#telegram.send(`Не смог разобрать голосовое: ${error.message}`, signal);
    } finally {
      // ✍ меняется на 👀, только когда дошла: иначе реакции могли бы прийти в обратном порядке.
      reacted.then(() => this.#telegram.react(message.message_id));
    }
    if (text === '') return this.#telegram.send('В голосовом не слышно речи.', signal);
    await this.#telegram.send(`🎤 ${text}`, signal, { plain: true });
    if (await this.#answerTask(message, text, signal) || this.#questions.takeText({ ...message, text })) return undefined;
    const content = [{ type: 'text', text }];
    if (message.caption) content.push({ type: 'text', text: message.caption });
    return this.#prompt(`tg-${updateId}-${message.message_id}`, content, signal);
  }

  #status() {
    if (this.#questions.waiting) return 'Жду твоего ответа на вопрос выше. Прервать: /heal';
    return this.#busy ? 'Отвечаю. Прервать: /heal' : 'Свободен.';
  }

  async #press(updateId, { id, data, message }, signal) {
    this.#telegram.acceptButton(id);
    const [, commandId, key] = HOST_BUTTON.exec(data) ?? [];
    if (commandId) {
      if (!this.#decide(commandId, key)) await this.#telegram.send('Этот запрос уже закрыт.', signal);
      return undefined;
    }
    const [, note, choice] = DREAM_BUTTON.exec(data) ?? [];
    if (note) return this.#telegram.send(await this.#answerDream(Number(note), choice), signal);
    const [, agent, sure] = STOP_BUTTON.exec(data) ?? [];
    if (agent) return this.#stopAgent(agent, sure, message, signal);
    const { kind, closed } = this.#questions.takeButton(data);
    if (!closed) return undefined;
    this.#telegram.removeButtons(message.message_id);
    if (kind === 'approval') return this.#telegram.send('Этот запрос уже закрыт, ничего не разрешаю.', signal);
    // Агент не дождался и продолжил, поэтому поздний ответ уходит обычной репликой.
    const label = message.reply_markup?.inline_keyboard.flat().find((button) => button.callback_data === data)?.text;
    if (label === undefined) return this.#telegram.send('Этот вопрос уже закрыт, ответь сообщением.', signal);
    return this.#prompt(`tg-${updateId}-${message.message_id}`, [{ type: 'text', text: `Отвечаю на вопрос «${message.text}»: ${label}` }], signal);
  }

  /** Поручение, которое владелец дал кнопкой. Повтор с тем же id DSH отбрасывает. */
  async sayForOwner(id, text, signal) {
    await this.#sessions.prompt({ sessionId: this.sessionId, requestId: `tg-${id}`, mode: 'queue', content: [{ type: 'text', text }] }, signal);
  }

  async #answerDream(id, choice) {
    try {
      return await this.#pressDream(id, choice);
    } catch (error) {
      return `Не получилось: ${error.message}`;
    }
  }

  /** Остановку не отменить, а в списке легко нажать случайно, поэтому переспрашивает. */
  async #stopAgent(number, sure, message, signal) {
    try {
      if (sure) {
        this.#telegram.removeButtons(message.message_id);
        await this.#telegram.send(this.#tasks.stopByNumber(number), signal);
        return;
      }
      const question = `Остановить ${agentName(this.#tasks.byNumber(number))}? Продолжить его потом нельзя, сделанное в файлах останется.`;
      await this.#telegram.send(question, signal, { buttons: [{ label: `⏹ Да, остановить №${number}`, data: `stop:${number}:yes` }] });
    } catch (error) {
      signal.throwIfAborted();
      await this.#telegram.send(error.message, signal);
    }
  }

  /** Повтор с тем же requestId DSH отбрасывает, поэтому после сбоя сообщение не задвоится. */
  async #prompt(requestId, content, signal) {
    const { sessionId } = this.#state;
    try {
      await this.#sessions.prompt({ sessionId, requestId, mode: 'queue', content }, signal);
    } catch (error) {
      signal.throwIfAborted();
      this.#problem(`сообщение не передано: ${error.message}`);
      await this.#telegram.send(`Не смог передать сообщение: ${error.message}`, signal);
    }
  }

  async #toTelegram(signal) {
    const address = { kind: 'session', sessionId: this.#state.sessionId };
    for await (const frame of this.#sessions.follow({ address, maxMessages: PAGE_MESSAGES }, signal)) {
      if (frame.type === 'snapshot') await this.#catchUp(address, frame, signal);
      else if (frame.type === 'event') {
        await this.#deliver(frame.event, signal);
        this.#onEvent(frame.event);
      }
    }
    throw new Error('чтение сессии закончилось');
  }

  /** Досылает то, что появилось, пока бот не работал. */
  async #catchUp(address, { records, hasMore }, signal) {
    let page = { records, hasMore };
    const events = records.map(({ event }) => event);
    while (page.hasMore && events[0].seq > this.#state.lastSeq + 1) {
      page = await this.#sessions.events({ address, beforeSeq: events[0].seq, maxMessages: PAGE_MESSAGES }, signal);
      events.unshift(...page.records.map(({ event }) => event));
    }
    for (const event of events) await this.#deliver(event, signal);
    const lastTurn = events.findLast(({ type }) => type === 'turn/start' || type === 'turn/end');
    // Без него ответ длиннее страницы, и прежнее состояние верно.
    if (lastTurn) this.#setBusy(lastTurn.type === 'turn/start');
    this.#tasks?.mainReady();
  }

  async #deliver(event, signal) {
    if (event.seq <= this.#state.lastSeq) return;
    const { type, data } = event;
    if (type === 'turn/start') this.#setBusy(true);
    else if (type === 'user/message') await this.#showUserMessage(data, signal);
    else if (type === 'assistant/message') {
      const text = textOf(data.message.content);
      if (this.#forClaude !== undefined && text.trim() !== '') this.#forClaude = text;
      await this.#sendText(text, signal);
      this.#hear({ from: HELPER, to: OWNER, text });
    } else if (type === 'turn/end') {
      this.#setBusy(false);
      if (this.#forClaude) this.#toClaude(this.#forClaude);
      this.#forClaude = undefined;
      const notice = TURN_NOTICES[data.reason.kind]?.(data.reason);
      if (notice) await this.#telegram.send(notice, signal);
    } else return;
    this.#update({ lastSeq: event.seq });
  }

  async #showUserMessage({ source, content }, signal) {
    // Остальные источники: служебный контекст DSH, владелец его не писал.
    if (source?.kind !== 'user') return;
    if (eventIdOf(source)) this.#tasks?.seenByMain(eventIdOf(source));
    if (askedBy(eventIdOf(source) ?? '') === 'claude') this.#forClaude = '';
    this.#hear({ from: eventIdOf(source) ? PLUGIN : OWNER, to: HELPER, text: textOf(content) });
    // Владелец уже видит своё сообщение в Telegram.
    if (TELEGRAM_REQUEST.test(source.rpcId ?? '')) return;
    if (eventIdOf(source)) await this.#sendText(textOf(content), signal);
    else await this.#sendText(`🖥 ${textOf(content) || '(вложение)'}`, signal);
  }

  async #sendText(text, signal) {
    if (text.trim() !== '') await this.#telegram.send(text, signal);
  }

  #setBusy(busy) {
    this.#busy = busy;
    this.#showTyping();
  }

  /** «Печатает…» видно, только пока агент работает сам, а не ждёт владельца. */
  #showTyping() {
    const visible = this.#busy && !this.#questions.waiting;
    if (visible === (this.#typing !== null)) return;
    clearInterval(this.#typing);
    this.#typing = null;
    if (!visible) return;
    this.#telegram.typing();
    this.#typing = setInterval(() => this.#telegram.typing(), TYPING_EVERY_MS);
  }

  /** Повторяющийся сбой попадает в журнал один раз. */
  #problem(text) {
    if (text !== this.#lastProblem) this.#log(text);
    this.#lastProblem = text;
  }

  #update(change) {
    this.#state = { ...this.#state, ...change };
    this.#save(this.#state);
  }
}

/** Файл из сообщения. mediaType есть только у картинки, которую может посмотреть модель. */
const fileOf = ({ photo, document, video, video_note: circle }) => {
  // Фотография приходит в нескольких размерах, последний самый большой.
  if (photo) return { fileId: photo.at(-1).file_id, name: 'photo.jpg', size: photo.at(-1).file_size, mediaType: 'image/jpeg' };
  const file = document ?? video ?? circle;
  if (!file) return null;
  const mediaType = IMAGE_TYPES.find((type) => type === document?.mime_type);
  return { fileId: file.file_id, name: file.file_name ?? (document ? 'file' : 'video.mp4'), size: file.file_size, mediaType };
};

const textOf = (content) => content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n\n');
