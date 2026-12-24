const FAILURES = 3;
const RETRY_MS = 20_000;

export const EMPTY_BRAIN = { backup: null };

const nameOf = ({ provider, model }) => `${provider}/${model}`;

/** Модель помощника: смена по команде и переход на запасную, когда основная отказывает. */
export class Brain {
  #llm;
  #current;
  #select;
  #sessions;
  #retry;
  #tell;
  #state;
  #save;
  #retryDelayMs;
  /** id сессии → сколько раз подряд не получился ответ. */
  #failures = new Map();
  #timers = new Set();

  /**
   * llm: каталог моделей DSH. current() возвращает текущую { provider, model }, select(сессия, модель) меняет её.
   * sessions(): главный и ведущие. retry(сессия) просит её ответить ещё раз. tell(текст) пишет владельцу.
   */
  constructor({ llm, current, select, sessions, retry, tell, state, save, retryDelayMs = RETRY_MS }) {
    this.#llm = llm;
    this.#current = current;
    this.#select = select;
    this.#sessions = sessions;
    this.#retry = retry;
    this.#tell = tell;
    this.#state = state;
    this.#save = save;
    this.#retryDelayMs = retryDelayMs;
  }

  close() {
    for (const timer of this.#timers) clearTimeout(timer);
  }

  async describe() {
    const names = (await this.#models()).map(nameOf);
    return [
      `Сейчас: ${nameOf(this.#current())}`,
      `Запасная: ${this.#state.backup ? nameOf(this.#state.backup) : 'не назначена'}`,
      `\nМодели:\n${names.join('\n')}`,
      '\nСменить: /brain имя. Назначить запасную: /brain_backup имя',
    ].join('\n');
  }

  async use(name) {
    const model = await this.#find(name);
    await this.#switch(model);
    return `Думаю теперь на ${nameOf(model)}.`;
  }

  async setBackup(name) {
    const model = await this.#find(name);
    this.#state = { backup: model };
    this.#save(this.#state);
    return `Запасная модель: ${nameOf(model)}. Перейду на неё после ${FAILURES} отказов подряд.`;
  }

  worked(sessionId) {
    this.#failures.delete(sessionId);
  }

  /** Первые отказы повторяет: чаще всего это сбой на минуту. */
  async failed(sessionId, reason) {
    const count = (this.#failures.get(sessionId) ?? 0) + 1;
    this.#failures.set(sessionId, count);
    if (count < FAILURES) {
      this.#later(() => this.#retry(sessionId));
      return;
    }
    if (count > FAILURES) return;
    const { backup } = this.#state;
    const now = nameOf(this.#current());
    if (!backup || nameOf(backup) === now) {
      this.#tell(`⚠️ Модель ${now} не отвечает ${FAILURES} раза подряд: ${reason}\n\nСменить её: /brain`);
      return;
    }
    await this.#switch(backup);
    this.#tell(`🔁 Модель ${now} не отвечает (${reason}). Перешёл на запасную: ${nameOf(backup)}. Вернуть: /brain ${now}`);
  }

  /** Сессии, у которых ответ не получился, после смены модели пробуют снова. */
  async #switch(model) {
    for (const sessionId of this.#sessions()) await this.#select(sessionId, model);
    const waiting = [...this.#failures.keys()];
    this.#failures.clear();
    for (const sessionId of waiting) this.#retry(sessionId);
  }

  #later(work) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      work();
    }, this.#retryDelayMs);
    this.#timers.add(timer);
  }

  async #models() {
    const lists = await Promise.all(this.#llm.listProviders().map(({ id }) => this.#llm.listModels(id).catch(() => [])));
    return lists.flat().map(({ provider, id }) => ({ provider, model: id }));
  }

  async #find(name) {
    const models = await this.#models();
    const found = models.filter((model) => nameOf(model) === name || model.model === name);
    if (found.length === 1) return found[0];
    const reason = found.length > 1 ? `Моделей ${name} несколько, назови с поставщиком` : `Нет модели ${name}`;
    throw new Error(`${reason}. Список: /brain`);
  }
}
