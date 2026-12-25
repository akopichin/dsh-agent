import fs from 'node:fs';
import path from 'node:path';

const FACT_LIMIT = 500;
// Список целиком стоит в каждом запросе к модели.
const LIST_LIMIT = 10_000;
const EMPTY = 'Пока ничего не запомнено.';

/** Постоянная память: факт на файл .md, имя файла и есть id. Файлы владелец может править сам. */
export class Memory {
  #folder;
  #now;

  constructor({ folder, now = () => new Date() }) {
    this.#folder = folder;
    this.#now = now;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  }

  remember(fact) {
    const text = fact.replaceAll(/\s+/g, ' ').trim();
    if (text === '') throw new Error('Нечего запоминать');
    if (text.length > FACT_LIMIT) throw new Error(`Факт длиннее ${FACT_LIMIT} знаков. Сократи или раздели`);
    if (this.#lines().some((line) => line.replace(/^.*?: /, '').replace(/ \(\d{4}-\d\d-\d\d\)$/, '') === text)) return 'Это уже записано.';
    if (this.#lines().join('\n').length + text.length > LIST_LIMIT) throw new Error('Память заполнена. Предложи владельцу, что забыть');
    const id = Math.max(0, ...this.#ids().filter((name) => /^\d+$/.test(name)).map(Number)) + 1;
    const date = this.#now().toLocaleDateString('sv-SE');
    fs.writeFileSync(this.#file(id), `${text} (${date})\n`, { flag: 'wx' });
    return `Запомнено под номером ${id}.`;
  }

  forget(id) {
    if (!this.#ids().includes(id)) throw new Error('Такой записи нет');
    fs.unlinkSync(this.#file(id));
    return 'Забыто.';
  }

  /** Все факты строками «id: текст». */
  list() {
    const text = this.#lines().join('\n');
    if (text === '') return EMPTY;
    return text.length > LIST_LIMIT ? `${text.slice(0, LIST_LIMIT)}\n… не поместилось, остальное в ${this.#folder}` : text;
  }

  /** Приписка к заданию агента, пустая без фактов. */
  forTask() {
    const text = this.list();
    return text === EMPTY ? '' : `\n\nЧто владелец просил помнить (задание важнее):\n${text}`;
  }

  #lines() {
    return this.#ids().map((id) => `${id}: ${fs.readFileSync(this.#file(id), 'utf8').replaceAll(/\s+/g, ' ').trim()}`);
  }

  #ids() {
    return fs.readdirSync(this.#folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'))
      .map((entry) => entry.name.slice(0, -'.md'.length))
      .sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
  }

  #file(id) {
    return path.join(this.#folder, `${id}.md`);
  }
}
