/** Подагенты и фоновые команды, которые запустил Codex. */
export class Background {
  #ctx;
  #log;

  constructor(ctx, log = () => {}) {
    this.#ctx = ctx;
    this.#log = log;
  }

  /** Разговор, с которого началась работа: у подагента это разговор Codex. */
  rootOf(sessionId) {
    const agent = this.#ctx.get('agents')?.get(sessionId);
    if (!agent) return sessionId;
    try {
      return this.#ctx.get('subagents').rootOf(agent).session.id;
    } catch {
      return sessionId;
    }
  }

  /** Сколько подагентов и команд сейчас работает. */
  count(sessionId) {
    return { helpers: this.#helpers(sessionId).length, commands: this.#commands(sessionId).length };
  }

  busy(sessionId) {
    const { helpers, commands } = this.count(sessionId);
    return helpers + commands > 0;
  }

  stop(sessionId) {
    for (const { id } of this.#helpers(sessionId)) this.#attempt(() => this.#ctx.get('subagents').interruptByUser(id));
    for (const { id } of this.#commands(sessionId)) this.#attempt(() => this.#ctx.get('jobs').kill(id, sessionId, 'задача закрыта'));
  }

  #helpers(sessionId) {
    const agents = this.#ctx.get('agents')?.list() ?? [];
    return agents.filter((agent) => agent.id !== sessionId && agent.status === 'running' && this.rootOf(agent.id) === sessionId);
  }

  #commands(sessionId) {
    return (this.#ctx.get('jobs')?.list(sessionId) ?? []).filter(({ status }) => status === 'running');
  }

  #attempt(action) {
    try {
      action();
    } catch (error) {
      this.#log(`остановка фоновой работы: ${error.message}`);
    }
  }
}
