import fs from 'node:fs';
import path from 'node:path';

const POLL_MS = 2000;
const LISTENING_MS = 60_000;

/** По этой пометке бот узнаёт, что реплай предназначен Claude. */
export const CLAUDE_MARK = '💬 Claude:';

/**
 * Переписка с Claude, который работает в другом контейнере: общего у них только папка.
 * to-claude читает claude-mail.sh, to-owner уходит владельцу, to-agent помощнику, to-mac выполняется на Mac с его разрешения.
 */
export class Mailbox {
  #folder;
  #receivers;
  #sendFile;
  #log;
  #timer = null;
  #pollMs;
  #lastProblem = '';

  /** toOwner(текст), toAgent(текст), toMac({ repo, command }) и sendFile(файл, подпись): сообщения удаляются, когда они закончились без ошибки. */
  constructor({ folder, toOwner, toAgent, toMac, sendFile, log = () => {}, pollMs = POLL_MS }) {
    this.#folder = folder;
    this.#receivers = { 'to-owner': toOwner, 'to-agent': toAgent, 'to-mac': (text) => this.#order(text, toMac) };
    this.#sendFile = sendFile;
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
    this.#put(text);
    return this.listening ? '📨 Передал Claude.' : '📨 Положил Claude в ящик, но сейчас он не слушает. Прочитает, когда вернётся.';
  }

  /** Сообщение от самого плагина. Черта у каждой строки: вывод команды не сойдёт за слова владельца. */
  report(text) {
    this.#put(`От плагина, не от владельца:\n${text.replaceAll(/^/gm, '│ ')}`);
  }

  #put(text) {
    const file = path.join(this.#folder, 'to-claude', `${Date.now()}-${process.hrtime.bigint()}`);
    fs.writeFileSync(`${file}.new`, text);
    fs.renameSync(`${file}.new`, `${file}.txt`);
  }

  /** Первая строка: папка проекта, дальше команда. Отказ получает Claude, повтор тут не поможет. */
  async #order(text, toMac) {
    const [repo, ...lines] = text.split('\n');
    const command = lines.join('\n').trim();
    try {
      await toMac({ repo, command });
    } catch (error) {
      this.report(`[команда на Mac, не принята]\n\n$ ${command}\n\n${error.message}`);
    }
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
      await this.#receiveFiles();
      this.#lastProblem = '';
    } catch (error) {
      if (this.#timer && error.message !== this.#lastProblem) this.#log(`переписка с Claude: ${error.message}`);
      this.#lastProblem = error.message;
    }
  }

  /** Файл лежит в папке 17.file под своим именем, подпись рядом: 17.caption. */
  async #receiveFiles() {
    const folder = path.join(this.#folder, 'to-owner');
    for (const entry of fs.readdirSync(folder).filter((name) => name.endsWith('.caption')).sort()) {
      const caption = path.join(folder, entry);
      const holder = caption.replace(/caption$/, 'file');
      const [name] = fs.readdirSync(holder);
      try {
        await this.#sendFile(path.join(holder, name), fs.readFileSync(caption, 'utf8').trim());
      } catch (error) {
        // Пропавшую сеть отправка пережидает сама, так что это отказ: повтор не поможет и задержит остальные файлы.
        if (!this.#timer) throw error;
        await this.#receivers['to-owner'](`Файл ${name} не дошёл. ${error.message}`);
      }
      fs.rmSync(caption);
      fs.rmSync(holder, { recursive: true });
    }
  }
}
