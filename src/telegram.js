import { setTimeout as sleep } from 'node:timers/promises';

import { split, toHtml } from './telegram-format.js';

const POLL_SECONDS = 50;
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
// Лимит Telegram 4096 знаков, запас на разметку.
const MESSAGE_LIMIT = 3500;
const CAPTION_LIMIT = 1024;
const PLAIN_PART = new RegExp(`[^]{1,${MESSAGE_LIMIT}}`, 'g');

/** Telegram отказал. Сбой сети выглядит иначе: это обычная ошибка fetch. */
class TelegramError extends Error {
  constructor({ error_code: code, description, parameters }) {
    super(`Telegram: ${description}`);
    this.code = code;
    this.retryAfterMs = (parameters?.retry_after ?? 0) * 1000;
  }
}

/** Бот, который говорит только с владельцем. */
export class Telegram {
  #url;
  #fileUrl;
  #chatId;
  #retryDelayMs;

  constructor({ token, chatId, apiBase = 'https://api.telegram.org', retryDelayMs = 5000 }) {
    this.#url = `${apiBase}/bot${token}`;
    this.#fileUrl = `${apiBase}/file/bot${token}`;
    this.#chatId = Number(chatId);
    this.#retryDelayMs = retryDelayMs;
  }

  /** Сообщения и нажатые кнопки владельца. Обновление считается принятым, когда читатель взял следующее. */
  async* updates(offset, signal) {
    let next = offset;
    while (!signal.aborted) {
      const updates = await this.#persist('getUpdates', { offset: next, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] }, signal);
      for (const { update_id: id, message, callback_query: button } of updates) {
        next = id + 1;
        const chat = (message ?? button?.message)?.chat.id;
        const author = (message ?? button)?.from?.id;
        const own = chat === this.#chatId && author === this.#chatId;
        yield own ? { id, message, button } : { id };
      }
    }
  }

  /**
   * Возвращает последнее сообщение, когда всё дошло: пропавшую сеть пережидает.
   * buttons: [{ label, data }], встают под последней частью текста. plain: показать текст буквально, без разметки.
   */
  async send(text, signal, { buttons = [], plain = false } = {}) {
    const parts = plain ? text.match(PLAIN_PART) : split(text, MESSAGE_LIMIT);
    let sent;
    for (const [index, part] of parts.entries()) {
      const message = { chat_id: this.#chatId, link_preview_options: { is_disabled: true } };
      if (buttons.length > 0 && index === parts.length - 1) {
        message.reply_markup = { inline_keyboard: buttons.map(({ label, data }) => [{ text: label, callback_data: data }]) };
      }
      sent = await this.#sendPart(message, part, plain, signal);
    }
    return sent;
  }

  /** image: содержимое файла. Подпись идёт буквально, длинная обрезается. */
  async sendPhoto(image, caption, signal) {
    return this.#persist('sendPhoto', { chat_id: this.#chatId, caption: caption.slice(0, CAPTION_LIMIT), photo: new Blob([image]) }, signal);
  }

  async #sendPart(message, text, plain, signal) {
    if (!plain) {
      try {
        return await this.#persist('sendMessage', { ...message, text: toHtml(text), parse_mode: 'HTML' }, signal);
      } catch (error) {
        // Разметка модели бывает неправильной, текст важнее неё.
        if (error.code !== 400) throw error;
      }
    }
    return this.#persist('sendMessage', { ...message, text }, signal);
  }

  /** Содержимое файла, который прислал владелец. */
  async download(fileId, signal) {
    const { file_path: file } = await this.#persist('getFile', { file_id: fileId }, signal);
    const response = await fetch(`${this.#fileUrl}/${file}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]) });
    if (!response.ok) throw new Error(`Telegram не отдал файл: ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  /** Меню по «/» видит только владелец. commands: [{ command, description }]. */
  async setMenu(commands, signal) {
    await this.#persist('setMyCommands', { commands, scope: { type: 'chat', chat_id: this.#chatId } }, signal);
  }

  /** Набор реакций задаёт Telegram, песочных часов в нём нет. */
  async react(messageId, emoji = '👀') {
    await this.#decorate('setMessageReaction', { message_id: messageId, reaction: [{ type: 'emoji', emoji }] });
  }

  async typing() {
    await this.#decorate('sendChatAction', { action: 'typing' });
  }

  async removeButtons(messageId) {
    await this.#decorate('editMessageReplyMarkup', { message_id: messageId });
  }

  /** Снимает часики с нажатой кнопки. */
  async acceptButton(id) {
    await this.#decorate('answerCallbackQuery', { callback_query_id: id });
  }

  /** Украшения: их сбой не должен мешать разговору. */
  async #decorate(method, params) {
    await this.#call(method, { chat_id: this.#chatId, ...params }).catch(() => {});
  }

  /** Повторяет, пока Telegram не ответит. Отказ по существу повтором не лечится. */
  async #persist(method, params, signal) {
    for (;;) {
      try {
        return await this.#call(method, params, signal);
      } catch (error) {
        signal.throwIfAborted();
        const refused = error instanceof TelegramError && error.code < 500 && error.code !== 429 && error.code !== 409;
        if (refused) throw error;
        await sleep(Math.max(error.retryAfterMs ?? 0, this.#retryDelayMs), undefined, { signal });
      }
    }
  }

  async #call(method, params, signal) {
    const timeout = AbortSignal.timeout((params.timeout ?? 0) * 1000 + REQUEST_TIMEOUT_MS);
    const response = await fetch(`${this.#url}/${method}`, {
      method: 'POST',
      ...encode(params),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const answer = await response.json();
    if (!answer.ok) throw new TelegramError(answer);
    return answer.result;
  }
}

/** Файл Telegram принимает только формой, остальное проще слать JSON. */
function encode(params) {
  if (!params.photo) return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) };
  const body = new FormData();
  for (const [name, value] of Object.entries(params)) body.append(name, value);
  return { body };
}
