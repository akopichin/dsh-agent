import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { split, toHtml } from './telegram-format.js';

const POLL_SECONDS = 50;
const REQUEST_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
// Лимит Telegram 4096 знаков, запас на разметку.
const MESSAGE_LIMIT = 3500;
const CAPTION_LIMIT = 1024;
const MB = 1024 * 1024;
// Больше Telegram от бота не принимает.
const FILE_LIMIT = 50 * MB;
const PHOTO_LIMIT = 10 * MB;
const DOCUMENT = { method: 'sendDocument', field: 'document' };
/** Что Telegram показывает прямо в чате. Остальное уходит документом. */
const KINDS = [
  { method: 'sendPhoto', field: 'photo', types: ['.png', '.jpg', '.jpeg', '.webp'], limit: PHOTO_LIMIT },
  { method: 'sendVideo', field: 'video', types: ['.mp4'], extra: { supports_streaming: true } },
  { method: 'sendAnimation', field: 'animation', types: ['.gif'] },
  { method: 'sendAudio', field: 'audio', types: ['.mp3', '.m4a'] },
];
/** Начало файла: по нему узнаём картинку без расширения, так DSH хранит скриншоты. */
const SIGNATURES = [
  ['.png', /^\x89PNG/],
  ['.jpg', /^\xff\xd8\xff/],
  ['.webp', /^RIFF[^]{4}WEBP/],
  ['.gif', /^GIF8/],
];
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
   * buttons: [{ label, data }], встают под последней частью текста, несколько в одном ряду вложенным списком. plain: показать текст буквально, без разметки.
   */
  async send(text, signal, { buttons = [], plain = false } = {}) {
    const parts = plain ? text.match(PLAIN_PART) : split(text, MESSAGE_LIMIT);
    let sent;
    for (const [index, part] of parts.entries()) {
      const message = { chat_id: this.#chatId, link_preview_options: { is_disabled: true } };
      if (buttons.length > 0 && index === parts.length - 1) {
        message.reply_markup = { inline_keyboard: buttons.map((row) => [row].flat().map(({ label, data }) => ({ text: label, callback_data: data }))) };
      }
      sent = await this.#sendPart(message, part, plain, signal);
    }
    return sent;
  }

  /** Картинку, видео и музыку показывает в чате, остальное шлёт документом. asFile: документом без сжатия. */
  async sendFile(file, caption, signal, { asFile = false } = {}) {
    const { size } = fs.statSync(file);
    if (size === 0) throw new Error('Файл пустой, Telegram такие не принимает.');
    if (size > FILE_LIMIT) throw new Error(`Файл ${Math.ceil(size / MB)} МБ, а бот может отправить до ${FILE_LIMIT / MB} МБ. Сожми его или раздели на части.`);
    const name = nameOf(file);
    const type = path.extname(name).toLowerCase();
    const kind = KINDS.find(({ types, limit = FILE_LIMIT }) => !asFile && types.includes(type) && size <= limit) ?? DOCUMENT;
    const long = caption.length > CAPTION_LIMIT;
    await this.#upload(kind, file, name, long ? '' : caption, signal);
    if (long) await this.send(caption, signal, { plain: true });
  }

  async #upload({ method, field, extra }, file, name, caption, signal) {
    const params = { chat_id: this.#chatId, caption, ...extra, file: { field, name, content: new Blob([await fs.promises.readFile(file)]) } };
    try {
      await this.#persist(method, params, signal);
    } catch (error) {
      // Бывает слишком длинная картинка или незнакомый кодек: документом дойдёт и такое.
      if (error.code !== 400 || method === DOCUMENT.method) throw error;
      await this.#upload(DOCUMENT, file, name, caption, signal);
    }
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
    const timeout = AbortSignal.timeout(params.file ? UPLOAD_TIMEOUT_MS : (params.timeout ?? 0) * 1000 + REQUEST_TIMEOUT_MS);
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

/** Имя для Telegram. Картинке без расширения добавляет его. */
function nameOf(file) {
  const name = path.basename(file);
  if (path.extname(name) !== '') return name;
  const start = Buffer.alloc(12);
  const descriptor = fs.openSync(file, 'r');
  try {
    fs.readSync(descriptor, start, 0, start.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  const [type = ''] = SIGNATURES.find(([, signature]) => signature.test(start.toString('latin1'))) ?? [];
  return name + type;
}

/** Файл Telegram принимает только формой, остальное проще слать JSON. */
function encode({ file, ...params }) {
  if (!file) return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) };
  const body = new FormData();
  for (const [name, value] of Object.entries(params)) body.append(name, value);
  body.append(file.field, file.content, file.name);
  return { body };
}
