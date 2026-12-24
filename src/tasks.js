import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LEADER_PRESET = 'dsh-agent-leader';
const EVENT_REQUEST = /^event-(.+)$/;
const SESSION_PAGE = 50;

/** Id реплики плагина по источнику user/message, undefined для остальных. */
export const eventIdOf = (source) => EVENT_REQUEST.exec(source?.rpcId ?? '')?.[1];

/** Ведущий закончил ответ не по своей воле. Прерывание владельцем сюда не входит. */
const LEADER_FAILURES = {
  blocked: () => 'DSH не принимает реплики, возможно, разговор ведущего в архиве',
  'max-tokens': () => 'ответ обрезан, модель дошла до предела длины',
};

// Без команд на Mac.
const NO_HOST = { busy: () => false, taskEnded() {}, async remember() {}, otherChanges: async () => '' };

// Без слежения за ранами.
const NO_WATCHER = { busy: () => false, lines: () => [], open: () => [], taskEnded() {} };

/** Задачи: у каждой свой ведущий (сессия DSH) и свой clodik (канал ACP). */
export class Tasks {
  #store;
  #sessions;
  #mainSession;
  #root;
  #openChannel;
  #show;
  #host;
  #watcher;
  #onEvent;
  #log;
  #retryDelayMs;
  #stop = new AbortController();
  /** id задачи → { channel, turn, watch, watching, silent }. silent: сколько раз подряд ведущий закончил ответ и ничего не ждёт. */
  #workers = new Map();
  #delivering = false;
  #delivery = Promise.resolve();
  /** Реплики, оставшиеся в очереди главного с прошлого запуска. */
  #leftInMain;

  /** mainSession() возвращает id сессии главного, openChannel({ id, cwd }) создаёт канал до clodik, show(sessionId, папка) добавляет разговор в список Desktop, onEvent(sessionId, событие) получает новые события ведущих. */
  constructor({ store, sessions, mainSession, root, openChannel, show = async () => {}, host = NO_HOST, watcher = NO_WATCHER, onEvent = () => {}, log = () => {}, retryDelayMs = 5000 }) {
    this.#store = store;
    this.#sessions = sessions;
    this.#mainSession = mainSession;
    this.#root = root;
    this.#openChannel = openChannel;
    this.#show = show;
    this.#host = host;
    this.#watcher = watcher;
    this.#onEvent = onEvent;
    this.#log = log;
    this.#retryDelayMs = retryDelayMs;
    this.#leftInMain = store.sentToMain();
  }

  /** Главный взял реплику в работу. */
  seenByMain(eventId) {
    this.#store.markSeen(eventId);
  }

  /** Журнал главного прочитан. Оставшееся в его очереди DSH сам не начнёт, пока не придёт новая реплика. */
  mainReady() {
    const queued = new Set(this.#store.sentToMain());
    const stuck = this.#leftInMain.some((id) => queued.has(id));
    this.#leftInMain = [];
    if (!stuck) return;
    this.#store.addEvent(null, 'main', 'DSH перезапускался, выше сообщения, которые ты не успел обработать.');
    this.#deliver();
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
    this.#host.remember(task).catch((error) => this.#log(`ветки задачи ${task.id} не запомнены: ${error.message}`));
    this.#deliver();
    return task;
  }

  /** Последние задачи с прогрессом. Ведущих не будит. */
  list() {
    return this.#store.recentTasks().map((task) => this.withProgress(task));
  }

  /** Строки о ранах и CI пишет код, остальное ведущий. */
  withProgress(task) {
    return { ...task, progress: [...this.#watcher.lines(task.id), this.#read(task, 'progress.md')].filter(Boolean).join('\n') };
  }

  /** Активная задача этого ведущего. */
  ofLeader(sessionId) {
    return this.#active(this.#store.taskOfLeader(sessionId));
  }

  message(id, text) {
    const task = this.#active(this.#store.task(id));
    this.#store.setWaitsOwner(task.id, false);
    this.#notify(task, 'leader', `[от главного]\n\n${text}`);
  }

  /** Прерывает ведущего и просит продолжить. */
  heal(id) {
    const task = this.#active(this.#store.task(id));
    this.#interrupt(task);
    this.#notify(task, 'leader', 'Владелец прервал твой ответ: похоже, ты завис. Проверь, на чём остановилась задача, и продолжай.');
    return `Прервал ведущего задачи «${task.title}» и попросил продолжить.`;
  }

  /** Разговор, который DSH ещё не открывал после запуска, прерывать не нужно: отказ не мешает остальному. */
  #interrupt({ id, leader }) {
    try {
      if (leader) this.#sessions.cancel({ sessionId: leader });
    } catch (error) {
      this.#log(`прерывание ведущего ${id}: ${error.message}`);
    }
  }

  /** Модель не ответила: сессия пробует ещё раз. */
  retry(sessionId) {
    const task = this.#store.taskOfLeader(sessionId);
    if (!task) this.#store.addEvent(null, 'main', '🔁 Прошлый ответ не получился из-за сбоя модели. Ответь на последнее сообщение владельца.');
    else if (task.status === 'active') this.#store.addEvent(task.id, 'leader', 'Прошлый ответ не получился из-за сбоя модели. Продолжай с того же места.');
    this.#deliver();
  }

  /** Ведущие незаконченных задач. */
  leaders() {
    return this.#store.activeTasks().map(({ leader }) => leader).filter(Boolean);
  }

  log(id) {
    const task = this.#store.task(id);
    if (!task) throw new Error('Такой задачи нет');
    return this.#store.lastClodik(id) ?? 'clodik ещё ничего не писал.';
  }

  /** Возвращает строки о ранах, которые остались идти сами по себе. */
  stop(id) {
    const task = this.#active(this.#store.task(id));
    const left = this.#watcher.lines(id);
    this.#interrupt(task);
    this.#end(task, 'stopped');
    return left;
  }

  async finish(task, { ok, result }) {
    if (ok && this.#host.busy(task.id)) throw new Error('Команда на Mac ещё выполняется или ждёт ответа владельца. Дождись её итога');
    const watched = this.#watcher.open(task.id);
    if (ok && watched.length > 0) throw new Error(`Ещё идёт: ${watched.join('; ')}. Дождись конца или сними наблюдение: unwatch с id в начале строки`);
    const changes = await this.#host.otherChanges(task);
    // Пока шла сверка, задачу могли остановить.
    this.#active(this.#store.task(task.id));
    const lines = this.#watcher.lines(task.id);
    const left = lines.length > 0 && `Продолжает идти без присмотра: ${lines.join('; ')}`;
    const report = [`${ok ? '✅ Задача закончена' : '❌ Задача не удалась'}: «${task.title}» (${task.id})`, result, left, changes].filter(Boolean).join('\n\n');
    this.#notify(task, 'main', report);
    this.#end(task, ok ? 'done' : 'failed');
  }

  /** Итог команды на Mac. */
  notifyLeader(task, text) {
    this.#notify(task, 'leader', text);
  }

  /** Реплика главному, не связанная с задачей. */
  notifyMain(text) {
    this.#store.addEvent(null, 'main', text);
    this.#deliver();
  }

  /** Активная задача по id. */
  byId(id) {
    return this.#active(this.#store.task(id));
  }

  progress(task, text) {
    fs.writeFileSync(path.join(this.#dir(task), 'progress.md'), `${text}\n`);
  }

  /** Вопрос владельцу. Прочитанные ведущим слова clodik прикладываются всегда: пересказ модели мог их исказить. */
  askOwner(task, text) {
    const words = this.#store.lastSeenClodik(task.id);
    const quote = words ? `\n\nСлова clodik дословно:\n\n${words}` : '';
    this.#store.setWaitsOwner(task.id, true);
    this.#notify(task, 'main', `❓ Вопрос по задаче «${task.title}» (${task.id})\n\n${text}${quote}\n\n↩️ Ответ реплаем в Telegram уйдёт дословно, минуя помощника (${task.id})`);
  }

  /** Ответ владельца реплаем на вопрос: модели его не пересказывают. Возвращает, кому он ушёл. */
  async ownerAnswer(id, question, answer) {
    const task = this.#active(this.#store.task(id));
    // Вопросов бывает несколько, а вопрос ведущего clodik не видел.
    const text = `Вопрос:\n${question}\n\nОтвет:\n${answer}`;
    if (this.#store.lastSeenClodik(id) === undefined) {
      this.message(id, text);
      return 'Передал ведущему дословно: clodik в этой задаче ещё не начинал.';
    }
    await this.sendClodik(task, `[ответ владельца, дословно]\n\n${text}`);
    this.#store.setWaitsOwner(id, false);
    this.#notify(task, 'leader', `[владелец ответил прямо clodik, ему не пересылай]\n\n${text}`);
    return 'Передал clodik дословно.';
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
    if (this.paused === value) return;
    this.#store.paused = value;
    if (value) return;
    for (const task of this.#store.activeTasks()) this.#notify(task, 'leader', 'Владелец снова разрешил поручения. Если тебе отказали из-за паузы, повтори и продолжай.');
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
    const worker = { channel, turn: null, watch: new AbortController(), watching: null, silent: 0 };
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
    this.#notify(task, 'leader', `[clodik, ${kind}]\n\n${text}`, text);
  }

  #end(task, status) {
    this.#store.setStatus(task.id, status);
    this.#host.taskEnded(task.id);
    this.#watcher.taskEnded(task.id);
    const worker = this.#workers.get(task.id);
    this.#workers.delete(task.id);
    worker?.watch.abort();
    worker?.channel.interrupt();
    worker?.channel.close().catch((error) => this.#log(`канал ${task.id}: ${error.message}`));
  }

  #notify(task, target, text, clodik) {
    this.#store.addEvent(task.id, target, text, clodik);
    this.#deliver();
  }

  /** Одна доставка на всех: порядок реплик сохраняется, сбой одной сессии не держит другие. */
  #deliver() {
    if (this.#delivering) return;
    this.#delivering = true;
    // Необработанная ошибка здесь уронила бы весь DSH.
    this.#delivery = this.#deliverAll().catch((error) => {
      this.#delivering = false;
      this.#log(`доставка остановилась: ${error.message}`);
    });
  }

  async #deliverAll() {
    const { signal } = this.#stop;
    while (!signal.aborted) {
      const failed = new Set();
      let sent = 0;
      for (const event of this.#store.newEvents()) {
        const session = event.target === 'main' ? 'main' : event.task;
        if (failed.has(session)) continue;
        try {
          await this.#send(event, signal);
          this.#store.markSent(event.id);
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
    // Пока создавалась сессия, задачу могли закрыть.
    if (target === 'leader' && this.#store.task(task).status !== 'active') return;
    if (!sessionId) throw new Error('сессия ещё не создана');
    await this.#sessions.prompt({
      sessionId, requestId: `event-${id}`, mode: 'queue', content: [{ type: 'text', text }],
    }, signal);
  }

  async #leader(task) {
    let { leader } = task;
    if (leader === null) {
      ({ sessionId: leader } = await this.#sessions.create({ cwd: task.cwd, agentPreset: LEADER_PRESET }));
      this.#store.setLeader(task.id, leader);
      await this.#sessions.rename({ sessionId: leader, title: `Задача: ${task.title}` }).catch(() => {});
    }
    if (this.#store.task(task.id).status !== 'active') return leader;
    const worker = this.#worker(task);
    if (!worker.watching) this.#show(leader, task.cwd).catch((error) => this.#log(`разговор ${task.id} не виден в Desktop: ${error.message}`));
    worker.watching ??= this.#watchLeader(task, leader, worker);
    return leader;
  }

  /** Следит, чтобы задача не встала молча. */
  async #watchLeader(task, sessionId, worker) {
    const signal = AbortSignal.any([worker.watch.signal, this.#stop.signal]);
    const address = { kind: 'session', sessionId };
    while (!signal.aborted) {
      try {
        for await (const frame of this.#sessions.follow({ address, maxMessages: SESSION_PAGE }, signal)) {
          const events = frame.type === 'snapshot' ? frame.records.map(({ event }) => event) : [frame.event];
          if (frame.type === 'event') this.#onEvent(sessionId, frame.event);
          for (const { type, data } of events) {
            const eventId = type === 'user/message' && eventIdOf(data.source);
            if (eventId) this.#store.markSeen(eventId);
            else if (type === 'turn/end' && frame.type === 'event') this.#leaderFinished(task, worker, data.reason);
          }
        }
      } catch (error) {
        if (!signal.aborted) this.#log(`ведущий ${task.id}: ${error.message}`);
      }
      await sleep(this.#retryDelayMs, undefined, { signal }).catch(() => {});
    }
  }

  #leaderFinished(task, worker, reason) {
    const failure = LEADER_FAILURES[reason.kind]?.(reason);
    if (failure) {
      this.#notify(task, 'main', `⚠️ Ведущий задачи «${task.title}» (${task.id}) не смог ответить: ${failure}`);
      return;
    }
    const { status, waits_owner: waitsOwner } = this.#store.task(task.id);
    const waiting = worker.channel.busy || this.#host.busy(task.id) || this.#watcher.busy(task.id) || waitsOwner || this.paused || this.#store.leaderHasUnseen(task.id);
    if (reason.kind !== 'completed' || status !== 'active') return;
    worker.silent = waiting ? 0 : worker.silent + 1;
    if (worker.silent === 1) {
      this.#notify(task, 'leader', 'Ты закончил ответ, но clodik сейчас не работает и вопроса владельцу нет. Сделай следующий шаг: clodik_send, host_run, run_decide, ask_owner или task_finish. Если ждёшь фоновую команду clodik, запиши это в progress.');
    } else if (worker.silent === 2) {
      this.#notify(task, 'main', `⚠️ Задача «${task.title}» (${task.id}) может стоять: ведущий ничего не поручил и не спросил.\n\n${this.#read(task, 'progress.md')}`);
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
