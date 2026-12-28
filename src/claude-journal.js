import { randomUUID } from 'node:crypto';

import { readJson, writeJson } from './json-file.js';

const KEEP = 200;
const OWNER = 'Ты';

/** Переписка с Claude для Desktop: в разговор DSH её не дописать, не запустив модель. */
export class ClaudeJournal {
  #file;
  #messages;

  constructor(file) {
    this.#file = file;
    this.#messages = readJson(file, { messages: [] }).messages;
  }

  /** Повтор с тем же id отбрасывается: письмо без сети отправляется несколько раз. */
  add({ id = randomUUID(), from = OWNER, to = OWNER, text }) {
    if (this.#messages.some((message) => message.id === id)) return;
    this.#messages = [...this.#messages, { id, at: Date.now(), from, to, text }].slice(-KEEP);
    writeJson(this.#file, { messages: this.#messages });
  }

  get messages() {
    return this.#messages;
  }

  /** Последнее сообщение владельцу: по нему Desktop отмечает непрочитанное. */
  get lastToOwner() {
    return this.#messages.findLast(({ to }) => to === OWNER)?.id ?? null;
  }
}
