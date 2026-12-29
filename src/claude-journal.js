import { randomUUID } from 'node:crypto';

import { readJson, writeJson } from './json-file.js';

const KEEP = 200;
export const OWNER = 'Ты';

/** Переписка с Claude для окна «💬 Claude» в Desktop. */
export class ClaudeJournal {
  #file;
  #messages;
  #onAdd;

  /** onAdd(сообщение) получает каждое новое сообщение. */
  constructor(file, onAdd = () => {}) {
    this.#file = file;
    this.#onAdd = onAdd;
    this.#messages = readJson(file, { messages: [] }).messages;
  }

  /** Повтор с тем же id отбрасывается: письмо без сети отправляется несколько раз. content: { text, ask }, ask: id команды, под которой нужны кнопки. */
  add({ id = randomUUID(), from = OWNER, to = OWNER, ...content }) {
    if (this.#messages.some((message) => message.id === id)) return;
    this.#messages = [...this.#messages, { id, at: Date.now(), from, to, ...content }].slice(-KEEP);
    writeJson(this.#file, { messages: this.#messages });
    this.#onAdd({ from, to, ...content });
  }

  get messages() {
    return this.#messages;
  }

  /** Последнее сообщение владельцу: по нему Desktop отмечает непрочитанное. */
  get lastToOwner() {
    return this.#messages.findLast(({ to }) => to === OWNER)?.id ?? null;
  }
}
