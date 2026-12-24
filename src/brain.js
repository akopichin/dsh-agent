const FAILURES = 3;
const RETRY_MS = 20_000;

/** efforts: имя модели → уровень рассуждений, с которым с неё ушли. */
export const EMPTY_BRAIN = { backup: null, efforts: {} };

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
  #log;
  #retryDelayMs;
  #queue = Promise.resolve();
  /** id сессии → сколько раз подряд не получился ответ. */
  #failures = new Map();
  /** id сессии без ответа → таймер повтора, или null, если повторов больше не будет. */
  #waiting = new Map();

  /**
   * llm: каталог моделей DSH. current(сессия) возвращает её { provider, model }, select(сессия, модель) меняет.
   * sessions(): главный и ведущие, главный первый. retry(сессия) просит её ответить ещё раз. tell(текст) пишет владельцу.
   */
  constructor({ llm, current, select, sessions, retry, tell, state, save, log = () => {}, retryDelayMs = RETRY_MS }) {
    this.#llm = llm;
    this.#current = current;
    this.#select = select;
    this.#sessions = sessions;
    this.#retry = retry;
    this.#tell = tell;
    this.#state = { ...EMPTY_BRAIN, ...state };
    this.#save = save;
    this.#log = log;
    this.#retryDelayMs = retryDelayMs;
  }

  close() {
    for (const timer of this.#waiting.values()) clearTimeout(timer);
  }

  async describe() {
    const names = (await this.#models()).map(nameOf);
    return [
      `Сейчас: ${nameOf(await this.#current(this.#sessions()[0]))}`,
      `Запасная: ${this.#state.backup ? nameOf(this.#state.backup) : 'не назначена'}`,
      `\nМодели:\n${names.join('\n')}`,
      '\nСменить: /brain имя. Назначить запасную: /brain_backup имя',
    ].join('\n');
  }

  async use(name) {
    const model = await this.#find(name);
    return `Думаю теперь на ${nameOf(model)}.${await this.#inTurn(() => this.#switch(model))}`;
  }

  async setBackup(name) {
    const backup = await this.#find(name);
    this.#remember({ backup });
    return `Запасная модель: ${nameOf(backup)}. Перейду на неё после ${FAILURES} отказов подряд.`;
  }

  /** Событие сессии. Повтор нужен, только пока она стоит без ответа. */
  async onEvent(sessionId, { type, data }) {
    if (type === 'turn/start') this.#stopWaiting(sessionId);
    if (type !== 'turn/end') return;
    if (data.reason.kind === 'error') await this.#failed(sessionId, data.reason.error.message);
    else this.#failures.delete(sessionId);
  }

  /** Первые отказы повторяет: чаще всего это сбой на минуту. */
  async #failed(sessionId, reason) {
    const count = (this.#failures.get(sessionId) ?? 0) + 1;
    this.#failures.set(sessionId, count);
    this.#stopWaiting(sessionId);
    this.#waiting.set(sessionId, count < FAILURES ? setTimeout(() => this.#retryNow(sessionId), this.#retryDelayMs) : null);
    if (count === FAILURES) await this.#inTurn(() => this.#useBackup(sessionId, reason));
  }

  async #useBackup(sessionId, reason) {
    // Пока ждали очереди, модель уже сменили.
    if (!this.#failures.has(sessionId)) return;
    const { backup } = this.#state;
    const now = nameOf(await this.#current(sessionId));
    if (!backup || nameOf(backup) === now) {
      this.#tell(`⚠️ Модель ${now} не отвечает ${FAILURES} раза подряд: ${reason}\n\nСменить её: /brain`);
      return;
    }
    try {
      const problems = await this.#switch(backup);
      this.#tell(`🔁 Модель ${now} не отвечает (${reason}). Перехожу на запасную: ${nameOf(backup)}. Вернуть: /brain ${now}${problems}`);
    } catch (error) {
      this.#tell(`⚠️ Модель ${now} не отвечает (${reason}), а перейти на запасную не получилось: ${error.message}\n\nВыбрать другую: /brain`);
    }
  }

  /** Смены модели идут по одной: отказать могут сразу несколько сессий. */
  #inTurn(work) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }

  /** Меняет модель, где получится, и просит ответить тех, кто стоит. Возвращает текст о неудачах. */
  async #switch(model) {
    const problems = [];
    const changed = [];
    const efforts = { ...this.#state.efforts };
    for (const sessionId of this.#sessions()) {
      try {
        const old = await this.#current(sessionId);
        await this.#select(sessionId, model);
        if (old.reasoningEffort) efforts[nameOf(old)] = old.reasoningEffort;
        this.#failures.delete(sessionId);
        changed.push(sessionId);
      } catch (error) {
        problems.push(error.message);
      }
    }
    if (changed.length === 0) throw new Error(problems[0] ?? 'разговоров ещё нет');
    this.#remember({ efforts });
    // Остальные снова спросили бы модель, которая не отвечает.
    for (const sessionId of changed) if (this.#waiting.has(sessionId)) this.#retryNow(sessionId);
    return problems.length === 0 ? '' : `\n\n⚠️ Не переключились разговоры: ${problems.length}. ${problems[0]}`;
  }

  #retryNow(sessionId) {
    this.#stopWaiting(sessionId);
    try {
      this.#retry(sessionId);
    } catch (error) {
      this.#log(`повтор ответа: ${error.message}`);
    }
  }

  #stopWaiting(sessionId) {
    clearTimeout(this.#waiting.get(sessionId));
    this.#waiting.delete(sessionId);
  }

  #remember(changes) {
    this.#state = { ...this.#state, ...changes };
    this.#save(this.#state);
  }

  async #models() {
    const lists = await Promise.all(this.#llm.listProviders().map(({ id }) => this.#llm.listModels(id).catch(() => [])));
    return lists.flat().map(({ provider, id }) => ({ provider, model: id }));
  }

  async #find(name) {
    const models = await this.#models();
    const found = models.filter((model) => nameOf(model) === name || model.model === name);
    if (found.length !== 1) {
      const reason = found.length > 1 ? `Моделей ${name} несколько, назови с поставщиком` : `Нет модели ${name}`;
      throw new Error(`${reason}. Список: /brain`);
    }
    const reasoningEffort = this.#state.efforts[nameOf(found[0])];
    return { ...found[0], ...(reasoningEffort && { reasoningEffort }) };
  }
}
