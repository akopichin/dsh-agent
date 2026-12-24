import { setTimeout as sleep } from 'node:timers/promises';

import { split, toHtml } from './telegram-format.js';

const POLL_SECONDS = 50;
const REQUEST_TIMEOUT_MS = 20_000;
// Лимит Telegram 4096 знаков, запас на разметку.
const MESSAGE_LIMIT = 3500;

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
  #chatId;
  #retryDelayMs;

  constructor({ token, chatId, apiBase = 'https://api.telegram.org', retryDelayMs = 5000 }) {
    this.#url = `${apiBase}/bot${token}`;
    this.#chatId = Number(chatId);
    this.#retryDelayMs = retryDelayMs;
  }

  /** Сообщения владельца. Обновление считается принятым, когда читатель взял следующее. */
  async* updates(offset, signal) {
    let next = offset;
    while (!signal.aborted) {
      const updates = await this.#persist('getUpdates', { offset: next, timeout: POLL_SECONDS, allowed_updates: ['message'] }, signal);
      for (const { update_id: id, message } of updates) {
        next = id + 1;
        const own = message?.chat.id === this.#chatId && message.from?.id === this.#chatId;
        yield { id, message: own ? message : null };
      }
    }
  }

  /** Возвращается, когда сообщение дошло: пропавшую сеть пережидает. */
  async send(text, signal) {
    for (const part of split(text, MESSAGE_LIMIT)) {
      const message = { chat_id: this.#chatId, link_preview_options: { is_disabled: true } };
      try {
        await this.#persist('sendMessage', { ...message, text: toHtml(part), parse_mode: 'HTML' }, signal);
      } catch (error) {
        if (error.code !== 400) throw error;
        // Разметка модели бывает неправильной, текст важнее неё.
        await this.#persist('sendMessage', { ...message, text: part }, signal);
      }
    }
  }

  /** Реакция и «печатает…» только украшают: их сбой не должен мешать разговору. */
  async react(messageId) {
    await this.#call('setMessageReaction', {
      chat_id: this.#chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji: '👀' }],
    }).catch(() => {});
  }

  async typing() {
    await this.#call('sendChatAction', { chat_id: this.#chatId, action: 'typing' }).catch(() => {});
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
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const answer = await response.json();
    if (!answer.ok) throw new TelegramError(answer);
    return answer.result;
  }
}
