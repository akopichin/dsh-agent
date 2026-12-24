import { setTimeout as sleep } from 'node:timers/promises';

const TELEGRAM_REQUEST = /^tg-\d+-(\d+)$/;
// Telegram гасит «печатает…» через 5 секунд.
const TYPING_EVERY_MS = 4000;
const HISTORY_MESSAGES = 200;

/** Чем закончился ответ, если не обычным образом. */
const TURN_NOTICES = {
  error: ({ error }) => `⚠️ Ответ не получился: ${error.message}`,
  aborted: () => '⏹ Ответ прерван.',
  interrupted: () => '⚠️ DSH перезапустился посреди ответа. Напиши «продолжай», если он ещё нужен.',
  blocked: () => '⚠️ DSH не пропустил это сообщение, причина видна в Desktop.',
  'max-tokens': () => '⚠️ Ответ обрезан: модель дошла до предела длины.',
};

export const EMPTY_CHAT = { sessionId: null, nextUpdate: 0, lastSeq: null };

/** Одна сессия DSH, в которую владелец пишет и из Desktop, и из Telegram. */
export class ChatBridge {
  #sessions;
  #telegram;
  #state;
  #save;
  #cwd;
  #log;
  #retryDelayMs;
  #typing = null;

  /** state: содержимое EMPTY_CHAT, save(state) записывает его на диск. */
  constructor({ sessions, telegram, state, save, cwd, log = () => {}, retryDelayMs = 2000 }) {
    this.#sessions = sessions;
    this.#telegram = telegram;
    this.#state = state;
    this.#save = save;
    this.#cwd = cwd;
    this.#log = log;
    this.#retryDelayMs = retryDelayMs;
  }

  /** Работает, пока не прервут signal. */
  async run(signal) {
    if (this.#state.sessionId === null) await this.#createSession();
    try {
      await Promise.all([this.#fromTelegram(signal), this.#toTelegram(signal)]);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.#stopTyping();
    }
  }

  async #createSession() {
    const { sessionId } = await this.#sessions.create({ cwd: this.#cwd });
    this.#update({ sessionId });
    await this.#sessions.rename({ sessionId, title: 'Помощник' });
  }

  async #fromTelegram(signal) {
    for await (const { id, message } of this.#telegram.updates(this.#state.nextUpdate, signal)) {
      if (message) await this.#receive(id, message, signal);
      this.#update({ nextUpdate: id + 1 });
    }
  }

  async #receive(updateId, message, signal) {
    const { text } = message;
    if (text === undefined) return this.#telegram.send('Пока понимаю только текст.', signal);
    if (text === '/start') return this.#telegram.send('На связи. Пиши сюда или в DSH Desktop, это один разговор.', signal);
    if (text === '/status') return this.#telegram.send(this.#typing ? 'Отвечаю. Прервать: /heal' : 'Свободен.', signal);
    if (text === '/heal' && !this.#typing) return this.#telegram.send('Сейчас нечего прерывать.', signal);
    try {
      // О прерванном ответе сообщит само событие turn/end.
      if (text === '/heal') return this.#sessions.cancel({ sessionId: this.#state.sessionId });
      await this.#sessions.prompt({
        sessionId: this.#state.sessionId,
        // Повтор с тем же id DSH отбрасывает, поэтому после сбоя сообщение не задвоится.
        requestId: `tg-${updateId}-${message.message_id}`,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, signal);
    } catch (error) {
      signal.throwIfAborted();
      this.#log(`сообщение не выполнено: ${error.message}`);
      await this.#telegram.send(`Не получилось: ${error.message}`, signal);
    }
    return undefined;
  }

  async #toTelegram(signal) {
    const address = { kind: 'session', sessionId: this.#state.sessionId };
    while (!signal.aborted) {
      try {
        for await (const frame of this.#sessions.follow({ address, maxMessages: HISTORY_MESSAGES }, signal)) {
          if (frame.type === 'snapshot') await this.#catchUp(frame, signal);
          else if (frame.type === 'event') await this.#deliver(frame.event, signal);
        }
      } catch (error) {
        signal.throwIfAborted();
        this.#log(`чтение сессии прервалось: ${error.message}`);
      }
      await sleep(this.#retryDelayMs, undefined, { signal });
    }
  }

  /** Досылает то, что появилось, пока бот не работал. При первом запуске старое не пересказывает. */
  async #catchUp({ cursor, records }, signal) {
    if (this.#state.lastSeq === null) this.#update({ lastSeq: cursor });
    for (const { event } of records) await this.#deliver(event, signal);
  }

  async #deliver(event, signal) {
    if (event.seq <= this.#state.lastSeq) return;
    const { type, data } = event;
    if (type === 'turn/start') this.#startTyping();
    else if (type === 'user/message') await this.#showUserMessage(data, signal);
    else if (type === 'assistant/message') await this.#sendText(textOf(data.message.content), signal);
    else if (type === 'turn/end') {
      this.#stopTyping();
      const notice = TURN_NOTICES[data.reason.kind]?.(data.reason);
      if (notice) await this.#telegram.send(notice, signal);
    } else return;
    this.#update({ lastSeq: event.seq });
  }

  async #showUserMessage({ source, content }, signal) {
    // Остальные источники: служебный контекст DSH, владелец его не писал.
    if (source?.kind !== 'user') return;
    const fromTelegram = TELEGRAM_REQUEST.exec(source.rpcId ?? '');
    if (fromTelegram) await this.#telegram.react(Number(fromTelegram[1]));
    else await this.#sendText(`🖥 ${textOf(content) || '(вложение)'}`, signal);
  }

  async #sendText(text, signal) {
    if (text.trim() !== '') await this.#telegram.send(text, signal);
  }

  #startTyping() {
    this.#stopTyping();
    this.#telegram.typing();
    this.#typing = setInterval(() => this.#telegram.typing(), TYPING_EVERY_MS);
  }

  #stopTyping() {
    clearInterval(this.#typing);
    this.#typing = null;
  }

  #update(change) {
    this.#state = { ...this.#state, ...change };
    this.#save(this.#state);
  }
}

const textOf = (content) => content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n\n');
