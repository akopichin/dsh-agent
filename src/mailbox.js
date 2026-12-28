import fs from 'node:fs';
import path from 'node:path';

const POLL_MS = 2000;
const LISTENING_MS = 60_000;

// Без записи переписки для Desktop.
const NO_JOURNAL = { add() {} };

/** По этой пометке бот узнаёт, что реплай предназначен Claude. */
export const CLAUDE_MARK = '💬 Claude:';

/**
 * Переписка с Claude, который работает в другом контейнере: общего у них только папка.
 * to-claude читает claude-mail.sh, to-owner уходит владельцу, to-agent помощнику и агентам, to-mac выполняется на Mac, оба с его разрешения.
 * agents.txt: кто сейчас работает, чтобы Claude знал номера.
 */
export class Mailbox {
  #folder;
  #receivers;
  #sendFile;
  #toAgent;
  #agents;
  #journal;
  /** Кому сообщение уже передаётся или ждёт разрешения. */
  #talking = new Set();
  #log;
  #timer = null;
  #pollMs;
  #lastProblem = '';
  #shownAgents;

  /** toOwner(текст), toAgent({ to, text }), toMac({ repo, command }) и sendFile(файл, подпись): сообщения удаляются, когда они закончились без ошибки. agents() возвращает текст для agents.txt. */
  constructor({ folder, toOwner, toAgent, toMac, sendFile, agents = () => '', journal = NO_JOURNAL, log = () => {}, pollMs = POLL_MS }) {
    this.#folder = folder;
    this.#receivers = { 'to-owner': toOwner, 'to-mac': (text) => this.#order(text, toMac) };
    this.#sendFile = sendFile;
    this.#toAgent = toAgent;
    this.#agents = agents;
    this.#journal = journal;
    this.#log = log;
    this.#pollMs = pollMs;
    for (const name of ['to-claude', 'to-agent', ...Object.keys(this.#receivers)]) fs.mkdirSync(path.join(folder, name), { recursive: true });
    this.#schedule();
  }

  close() {
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  send(text) {
    if (!text) throw new Error('напиши текст после /claude');
    this.#put(text);
    this.#journal.add({ to: 'Claude', text });
    return this.listening ? '📨 Передал Claude.' : '📨 Положил Claude в ящик, но сейчас он не слушает. Прочитает, когда вернётся.';
  }

  /** Сообщение от самого плагина. */
  report(text) {
    this.#quote('От плагина, не от владельца', text);
  }

  /** Слова агента или помощника. */
  relay(from, text) {
    this.#quote(`Пишет ${from}, не владелец`, text);
    this.#journal.add({ from, to: 'Claude', text });
  }

  /** Черта у каждой строки: чужой текст не сойдёт за слова владельца. */
  #quote(title, text) {
    this.#put(`${title}:\n${text.replaceAll(/^/gm, '│ ')}`);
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
      this.#showAgents();
      this.#passToAgents();
      for (const [name, deliver] of Object.entries(this.#receivers)) {
        for (const { file, text } of this.#letters(name)) {
          // До отправки: в Desktop сообщение видно и без сети.
          if (text && name === 'to-owner') this.#journal.add({ id: path.basename(file), from: 'Claude', text });
          if (text) await deliver(text);
          fs.rmSync(file);
        }
      }
      await this.#receiveFiles();
      this.#lastProblem = '';
    } catch (error) {
      if (this.#timer && error.message !== this.#lastProblem) this.#log(`переписка с Claude: ${error.message}`);
      this.#lastProblem = error.message;
    }
  }

  #letters(name) {
    const folder = path.join(this.#folder, name);
    return fs.readdirSync(folder).filter((entry) => entry.endsWith('.txt')).sort().map((entry) => {
      const file = path.join(folder, entry);
      return { file, text: fs.readFileSync(file, 'utf8').trim() };
    });
  }

  /** Владелец может отвечать долго, остальная почта его не ждёт. Одному адресату письма идут по порядку. */
  #passToAgents() {
    for (const { file, text: letter } of this.#letters('to-agent')) {
      const [to, ...lines] = letter.split('\n');
      if (this.#talking.has(to)) continue;
      this.#talking.add(to);
      this.#toAgent({ to, text: lines.join('\n').trim() })
        .then(() => fs.rmSync(file))
        .catch((error) => { if (this.#timer) this.#log(`сообщение Claude для ${to}: ${error.message}`); })
        .finally(() => this.#talking.delete(to));
    }
  }

  #showAgents() {
    const text = this.#agents();
    if (text === this.#shownAgents) return;
    fs.writeFileSync(path.join(this.#folder, 'agents.txt'), `${text}\n`);
    this.#shownAgents = text;
  }

  /** Файл лежит в папке 17.file под своим именем, подпись рядом: 17.caption. */
  async #receiveFiles() {
    const folder = path.join(this.#folder, 'to-owner');
    for (const entry of fs.readdirSync(folder).filter((name) => name.endsWith('.caption')).sort()) {
      const caption = path.join(folder, entry);
      const holder = caption.replace(/caption$/, 'file');
      const [name] = fs.readdirSync(holder);
      const text = fs.readFileSync(caption, 'utf8').trim();
      this.#journal.add({ id: entry, from: 'Claude', text: [`📎 ${name}, файл в Telegram`, text].filter(Boolean).join('\n\n') });
      try {
        await this.#sendFile(path.join(holder, name), text);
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
