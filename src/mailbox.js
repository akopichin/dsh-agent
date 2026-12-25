import fs from 'node:fs';
import path from 'node:path';

const POLL_MS = 2000;
const LISTENING_MS = 60_000;

/** По этой пометке бот узнаёт, что реплай предназначен Claude. */
export const CLAUDE_MARK = '💬 Claude:';

/**
 * Переписка с Claude, который работает в другом контейнере: общего у них только папка.
 * to-claude читает claude-mail.sh, to-owner уходит владельцу, to-agent помощнику.
 */
export class Mailbox {
  #folder;
  #receivers;
  #showOwner;
  #log;
  #timer = null;
  #pollMs;
  #lastProblem = '';

  /** toOwner(текст), toAgent(текст) и showOwner(картинка, подпись): файлы удаляются, когда они закончились без ошибки. */
  constructor({ folder, toOwner, toAgent, showOwner, log = () => {}, pollMs = POLL_MS }) {
    this.#folder = folder;
    this.#receivers = { 'to-owner': toOwner, 'to-agent': toAgent };
    this.#showOwner = showOwner;
    this.#log = log;
    this.#pollMs = pollMs;
    for (const name of ['to-claude', ...Object.keys(this.#receivers)]) fs.mkdirSync(path.join(folder, name), { recursive: true });
    this.#schedule();
  }

  close() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  send(text) {
    if (!text) throw new Error('напиши текст после /claude');
    const file = path.join(this.#folder, 'to-claude', `${Date.now()}-${process.hrtime.bigint()}`);
    fs.writeFileSync(`${file}.new`, text);
    fs.renameSync(`${file}.new`, `${file}.txt`);
    return this.listening ? '📨 Передал Claude.' : '📨 Положил Claude в ящик, но сейчас он не слушает. Прочитает, когда вернётся.';
  }

  /** Ждёт ли Claude сообщений прямо сейчас. */
  get listening() {
    const { mtimeMs = 0 } = fs.statSync(path.join(this.#folder, 'listening'), { throwIfNoEntry: false }) ?? {};
    return Date.now() - mtimeMs < LISTENING_MS;
  }

  #schedule() {
    this.#timer = setTimeout(async () => {
      await this.#receive();
      if (this.#timer) this.#schedule();
    }, this.#pollMs);
  }

  async #receive() {
    try {
      for (const [name, deliver] of Object.entries(this.#receivers)) {
        const folder = path.join(this.#folder, name);
        for (const file of fs.readdirSync(folder).filter((entry) => entry.endsWith('.txt')).sort()) {
          const text = fs.readFileSync(path.join(folder, file), 'utf8').trim();
          if (text) await deliver(text);
          fs.rmSync(path.join(folder, file));
        }
      }
      await this.#receivePictures();
      this.#lastProblem = '';
    } catch (error) {
      if (this.#timer && error.message !== this.#lastProblem) this.#log(`переписка с Claude: ${error.message}`);
      this.#lastProblem = error.message;
    }
  }

  /** Картинка лежит рядом с подписью: 17.photo и 17.image. */
  async #receivePictures() {
    const folder = path.join(this.#folder, 'to-owner');
    for (const file of fs.readdirSync(folder).filter((entry) => entry.endsWith('.photo')).sort()) {
      const caption = path.join(folder, file);
      const image = caption.replace(/photo$/, 'image');
      await this.#showOwner(fs.readFileSync(image), fs.readFileSync(caption, 'utf8').trim());
      fs.rmSync(caption);
      fs.rmSync(image);
    }
  }
}
