const CHECK_MS = 30_000;
const MINUTE = 60_000;

/** Отчёты по таймеру: плагин сам шлёт прогресс в Telegram, модель не вызывается. */
export class Reports {
  #store;
  #telegram;
  #describe;
  #log;
  #now;
  #stop = new AbortController();
  #timer = null;
  #ticking = null;

  /** describe(задача) возвращает текст отчёта. */
  constructor({ store, telegram, describe, log = () => {}, now = Date.now }) {
    this.#store = store;
    this.#telegram = telegram;
    this.#describe = describe;
    this.#log = log;
    this.#now = now;
  }

  start() {
    const tick = () => this.tick().catch((error) => { if (!this.#stop.signal.aborted) this.#log(`отчёты: ${error.message}`); });
    this.#timer = setInterval(tick, CHECK_MS);
    tick();
  }

  async close() {
    clearInterval(this.#timer);
    this.#stop.abort();
    await this.#ticking?.catch(() => {});
  }

  /** minutes: 0 выключает отчёты. */
  set(task, minutes) {
    if (!Number.isInteger(minutes) || minutes < 0) throw new Error('Минуты: целое число, 0 выключает отчёты');
    this.#store.setReport(task.id, minutes * MINUTE, this.#now() + minutes * MINUTE);
    return minutes === 0 ? 'Отчёты выключены.' : `Отчёт каждые ${minutes} мин. придёт в Telegram сам, без тебя.`;
  }

  /** Отчёты, пропущенные за время сна Mac, приходят одним. */
  tick() {
    this.#ticking ??= this.#tick().finally(() => { this.#ticking = null; });
    return this.#ticking;
  }

  async #tick() {
    for (const { task, every_ms: every } of this.#store.dueReports(this.#now())) {
      try {
        await this.#telegram.send(`📊 ${this.#describe(this.#store.task(task))}`, this.#stop.signal);
      } catch (error) {
        // Отказ по одному отчёту не должен держать остальные.
        if (this.#stop.signal.aborted) return;
        this.#log(`отчёт ${task}: ${error.message}`);
      }
      this.#store.delayReport(task, this.#now() + every);
    }
  }
}
