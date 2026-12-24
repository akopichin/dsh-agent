import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LEADER_PRESET = 'dsh-agent-leader';
/** По этому началу requestId чат узнаёт реплики плагина. */
export const EVENT_REQUEST = 'event-';

/** Задачи: у каждой свой ведущий (сессия DSH) и свой clodik (канал ACP). */
export class Tasks {
  #store;
  #sessions;
  #mainSession;
  #root;
  #openChannel;
  #log;
  #retryDelayMs;
  #stop = new AbortController();
  /** id задачи → { channel, turn, watch }. */
  #workers = new Map();
  #delivering = false;
  #delivery = Promise.resolve();

  /** mainSession() возвращает id сессии главного, openChannel({ id, cwd }) создаёт канал до clodik. */
  constructor({ store, sessions, mainSession, root, openChannel, log = () => {}, retryDelayMs = 5000 }) {
    this.#store = store;
    this.#sessions = sessions;
    this.#mainSession = mainSession;
    this.#root = root;
    this.#openChannel = openChannel;
    this.#log = log;
    this.#retryDelayMs = retryDelayMs;
  }

  /** Поднимает задачи, которые шли до перезапуска DSH. */
  start() {
    for (const task of this.#store.activeTasks()) {
      const worker = this.#worker(task);
      this.#follow(task, worker, worker.channel.resumePending());
      if (task.leader) this.#notify(task, 'leader', 'DSH перезапускался. Проверь, на чём остановилась задача, и продолжай. Если ждёшь ответа clodik, он придёт сам.');
    }
    this.#deliver();
  }

  async close() {
    this.#stop.abort();
    await Promise.all([...this.#workers.values()].map(({ channel }) => channel.close()));
    await this.#delivery;
  }

  create({ title, cwd, instructions }) {
    this.#refuseWhenPaused();
    const folder = path.resolve(cwd.replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Нет папки ${folder}`);
    const task = this.#store.createTask({ title, cwd: folder }, `Задача «${title}», папка ${folder}.\n\n${instructions}`);
    fs.mkdirSync(this.#dir(task), { recursive: true });
    fs.writeFileSync(path.join(this.#dir(task), 'task.md'), `# ${title}\n\n${instructions}\n`);
    this.progress(task, 'Состояние: только создана');
    this.#deliver();
    return task;
  }

  /** Последние задачи с прогрессом. Ведущих не будит. */
  list() {
    return this.#store.recentTasks().map((task) => ({ ...task, progress: this.#read(task, 'progress.md') }));
  }

  /** Активная задача этого ведущего. */
  ofLeader(sessionId) {
    return this.#active(this.#store.taskOfLeader(sessionId));
  }

  message(id, text) {
    this.#notify(this.#active(this.#store.task(id)), 'leader', `[от главного]\n\n${text}`);
  }

  stop(id) {
    const task = this.#active(this.#store.task(id));
    if (task.leader) this.#sessions.cancel({ sessionId: task.leader });
    this.#end(task, 'stopped');
  }

  finish(task, { ok, result }) {
    this.#notify(task, 'main', `${ok ? '✅ Задача закончена' : '❌ Задача не удалась'}: «${task.title}» (${task.id})\n\n${result}`);
    this.#end(task, ok ? 'done' : 'failed');
  }

  progress(task, text) {
    fs.writeFileSync(path.join(this.#dir(task), 'progress.md'), `${text}\n`);
  }

  /** Вопрос владельцу. Слова clodik плагин прикладывает сам, чтобы модель их не пересказала. */
  askOwner(task, { text, quoteClodik }) {
    const quote = quoteClodik ? `\n\nСлова clodik дословно:\n\n${this.#read(task, 'clodik.md')}` : '';
    this.#notify(task, 'main', `❓ Вопрос по задаче «${task.title}» (${task.id})\n\n${text}${quote}`);
  }

  /** Возвращается сразу, ответ clodik придёт ведущему отдельной репликой. */
  async sendClodik(task, text) {
    this.#refuseWhenPaused();
    const worker = this.#worker(task);
    if (worker.channel.busy) {
      try {
        await worker.channel.steer(text);
        return 'Дописано на ходу, clodik учтёт это в текущей работе.';
      } catch {
        // clodik закончил раньше, чем дошёл текст: это новое поручение.
        await worker.turn;
      }
    }
    this.#follow(task, worker, worker.channel.ask(text));
    return 'Отправлено. Ответ придёт отдельной репликой, ждать его не нужно.';
  }

  interruptClodik(task) {
    this.#worker(task).channel.interrupt();
  }

  get paused() {
    return this.#store.paused;
  }

  set paused(value) {
    this.#store.paused = value;
  }

  #refuseWhenPaused() {
    if (this.paused) throw new Error('Владелец остановил новые поручения командой /stop. Разрешит он сам: /start_work');
  }

  #active(task) {
    if (task?.status !== 'active') throw new Error('Такой активной задачи нет');
    return task;
  }

  #worker(task) {
    const existing = this.#workers.get(task.id);
    if (existing) return existing;
    const channel = this.#openChannel({ id: task.id, cwd: task.cwd });
    const worker = { channel, turn: null, watch: new AbortController() };
    channel.on('message', (text) => this.#fromClodik(task, 'сообщение после фоновой команды', text));
    channel.on('stopped', (reason) => this.#notify(task, 'leader', `[clodik остановился: ${reason}]\n\nЕго фоновые команды могли погибнуть. Попроси его проверить состояние и продолжить.`));
    this.#workers.set(task.id, worker);
    return worker;
  }

  /** Ждёт ответа clodik в фоне и отдаёт его ведущему. */
  #follow(task, worker, turn) {
    worker.turn = turn.then((answer) => {
      if (answer === null) return;
      if (answer.stopReason === 'cancelled') this.#notify(task, 'leader', '[clodik прерван]');
      else this.#fromClodik(task, 'ответ', answer.text);
    }).catch((error) => {
      // Закрытый канал сохранил поручение: его доведёт следующий запуск.
      if (this.#stop.signal.aborted || !this.#workers.has(task.id)) return;
      this.#notify(task, 'leader', `[clodik не ответил]\n\n${error.message}`);
      this.#notify(task, 'main', `⚠️ clodik не ответил по задаче «${task.title}» (${task.id}): ${error.message}`);
    });
  }

  #fromClodik(task, kind, text) {
    fs.writeFileSync(path.join(this.#dir(task), 'clodik.md'), text);
    this.#notify(task, 'leader', `[clodik, ${kind}]\n\n${text}`);
  }

  #end(task, status) {
    this.#store.setStatus(task.id, status);
    const worker = this.#workers.get(task.id);
    this.#workers.delete(task.id);
    worker?.watch.abort();
    worker?.channel.interrupt();
    worker?.channel.close().catch((error) => this.#log(`канал ${task.id}: ${error.message}`));
  }

  #notify(task, target, text) {
    this.#store.addEvent(task.id, target, text);
    this.#deliver();
  }

  /** Одна доставка на всех: порядок реплик сохраняется, сбой одной сессии не держит другие. */
  #deliver() {
    if (this.#delivering) return;
    this.#delivering = true;
    this.#delivery = this.#deliverAll();
  }

  async #deliverAll() {
    const { signal } = this.#stop;
    while (!signal.aborted) {
      const failed = new Set();
      let sent = 0;
      for (const event of this.#store.pendingEvents()) {
        const session = event.target === 'main' ? 'main' : event.task;
        if (failed.has(session)) continue;
        try {
          await this.#send(event, signal);
          this.#store.markDelivered(event.id);
          sent += 1;
        } catch (error) {
          if (signal.aborted) return;
          failed.add(session);
          this.#log(`реплика для ${session} не доставлена: ${error.message}`);
        }
      }
      if (failed.size > 0) await sleep(this.#retryDelayMs, undefined, { signal }).catch(() => {});
      else if (sent === 0) {
        // Сразу здесь: реплика, добавленная после этой строки, начнёт новую доставку.
        this.#delivering = false;
        return;
      }
    }
  }

  /** Повтор с тем же requestId DSH отбрасывает, поэтому после сбоя реплика не задвоится. */
  async #send({ id, task, target, text }, signal) {
    const sessionId = target === 'main' ? this.#mainSession() : await this.#leader(this.#store.task(task));
    if (!sessionId) throw new Error('сессия ещё не создана');
    await this.#sessions.prompt({
      sessionId, requestId: `${EVENT_REQUEST}${id}`, mode: 'queue', content: [{ type: 'text', text }],
    }, signal);
  }

  async #leader(task) {
    let { leader } = task;
    if (leader === null) {
      ({ sessionId: leader } = await this.#sessions.create({ cwd: task.cwd, agentPreset: LEADER_PRESET }));
      this.#store.setLeader(task.id, leader);
      await this.#sessions.rename({ sessionId: leader, title: `Задача: ${task.title}` }).catch(() => {});
    }
    const worker = this.#worker(task);
    if (!worker.watching) worker.watching = this.#watchLeader(task, leader, worker.watch.signal);
    return leader;
  }

  /** Сбой модели ведущего иначе никто бы не заметил: задача молча встала бы. */
  async #watchLeader(task, sessionId, watch) {
    const signal = AbortSignal.any([watch, this.#stop.signal]);
    while (!signal.aborted) {
      try {
        for await (const { type, event } of this.#sessions.follow({ address: { kind: 'session', sessionId }, maxMessages: 1 }, signal)) {
          if (type !== 'event' || event.type !== 'turn/end' || event.data.reason.kind !== 'error') continue;
          this.#notify(task, 'main', `⚠️ Ведущий задачи «${task.title}» (${task.id}) не смог ответить: ${event.data.reason.error.message}`);
        }
      } catch (error) {
        if (!signal.aborted) this.#log(`ведущий ${task.id}: ${error.message}`);
      }
      await sleep(this.#retryDelayMs, undefined, { signal }).catch(() => {});
    }
  }

  #dir(task) {
    return path.join(this.#root, 'tasks', task.id);
  }

  #read(task, name) {
    try {
      return fs.readFileSync(path.join(this.#dir(task), name), 'utf8').trim();
    } catch {
      return '';
    }
  }
}
