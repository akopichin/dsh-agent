import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AcpConnection, AcpError, ConnectionLost } from './acp-connection.js';
import { WorkerDir } from './worker-dir.js';

export const RECOVERY_TEXT = 'Связь прервалась, проверь состояние и продолжай.';

// Без этих возможностей адаптер молчит, пока Claude повторяет запросы без сети,
// а свои уведомления подмешивает в текст ответа.
const CLIENT_CAPABILITIES = {
  session: { notices: {} },
  _meta: { jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } } },
};

const AUTH_REQUIRED = -32000;
const NOT_FOUND = -32002;

// С первого из них сессия Claude уже записана на диск.
const WORK_UPDATES = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call']);

const MAX_FAILURES = 3;
// Процесс, проживший столько, поднялся удачно: его обрыв начинает счёт неудач заново.
const STABLE_MS = 10 * 60 * 1000;
const SHIM_DIR = fileURLToPath(new URL('../bin/shim', import.meta.url));

/** Одна постоянная сессия Claude поверх сменяющихся процессов `clodik --acp`. */
export class ClodikChannel extends EventEmitter {
  lastActivityAt = null;

  #options;
  #dir;
  #state;
  #connection = null;
  #locked = false;
  #closed = false;
  #turn = null;
  /** Текст, который Claude пишет сам, когда завершилась его фоновая команда. */
  #background = '';
  /** Последний сбой сети вне реплики, после которого Claude ещё ничего не написал. */
  #backgroundFailure = null;

  constructor({
    id, cwd, root = path.join(os.homedir(), '.dsh-agent/workers'), command = ['clodik', '--acp'], env = process.env,
    restartDelayMs = 2000, outageDelayMs = 60_000, connectTimeoutMs = 120_000,
  }) {
    super();
    this.#options = { id, cwd, command, env, restartDelayMs, outageDelayMs, connectTimeoutMs };
    this.#dir = new WorkerDir(root, id);
    this.#state = this.#dir.readState();
  }

  get busy() {
    return this.#turn !== null;
  }

  /** Реплика отложена: канал ждёт, пока вернётся сеть или поднимется процесс. */
  get waiting() {
    return this.#turn?.waiting ?? false;
  }

  get connected() {
    return this.#connection?.connected ?? false;
  }

  get sessionId() {
    return this.#state.sessionId;
  }

  /** Отправляет реплику и ждёт итогового ответа. Незаконченная прошлая реплика уходит вместе с ней. */
  async ask(text) {
    this.#open();
    this.#dir.log({ type: 'ask', text });
    if (this.#state.pendingTurn === null) this.#save({ pendingTurn: text, pendingSent: false });
    else this.#appendToPending(text);
    return this.#runTurn();
  }

  /** Доводит реплику, которую прошлый канал не успел закончить. */
  async resumePending() {
    this.#open();
    return this.#state.pendingTurn === null ? null : this.#runTurn();
  }

  /** Дописывает в идущую реплику, не дожидаясь её конца. */
  async steer(text) {
    if (!this.busy) throw new Error(IDLE_MESSAGE);
    this.#appendToPending(text);
    this.#dir.log({ type: 'steer', text });
    // Поручение ещё не у агента: дописанное уйдёт вместе с ним.
    if (!this.#turn.prompting) return;
    try {
      const { outcome } = await this.#connection.request('_session/steering', {
        sessionId: this.sessionId, prompt: textBlocks(text), _meta: { steering: { idleBehavior: 'promptRequired' } },
      });
      if (outcome === 'promptRequired') throw new Error(IDLE_MESSAGE);
    } catch (error) {
      // После обрыва агент получит поручение заново, уже с дописанным.
      if (!isBreak(error)) throw error;
    }
  }

  interrupt() {
    this.#turn?.stop.abort();
    const backgroundOnly = !this.busy && this.connected;
    if (this.#turn?.prompting || backgroundOnly) this.#connection.notify('session/cancel', { sessionId: this.sessionId });
  }

  /** Незаконченная реплика остаётся в состоянии, её доведёт resumePending следующего канала. */
  async close() {
    this.#closed = true;
    this.#turn?.stop.abort();
    await this.#connection?.close();
    if (this.#locked) this.#dir.unlock();
    this.#locked = false;
  }

  async #runTurn() {
    this.#turn = { text: '', prompting: false, waiting: false, stop: new AbortController() };
    try {
      const answer = await this.#promptUntilAnswered();
      this.#dir.writeAnswer(answer.text);
      this.#dir.log({ type: 'answer', stopReason: answer.stopReason });
      this.#save({ pendingTurn: null });
      return answer;
    } catch (error) {
      this.#dir.log({ type: 'error', message: error.message });
      throw error;
    } finally {
      this.#turn = null;
    }
  }

  async #promptUntilAnswered() {
    const { signal } = this.#turn.stop;
    let failures = 0;
    for (;;) {
      const startedAt = Date.now();
      let delayMs = this.#options.outageDelayMs;
      try {
        await this.#connect();
        const answer = await this.#prompt();
        if (answer) return answer;
      } catch (error) {
        if (!isBreak(error)) throw error;
        await this.#connection.close();
        if (!signal.aborted) {
          failures = Date.now() - startedAt >= STABLE_MS ? 1 : failures + 1;
          if (failures > MAX_FAILURES) throw new Error(`Агент не поднялся три раза подряд: ${error.message}`);
          this.#dir.log({ type: 'restart', attempt: failures, reason: error.message });
          this.emit('restart', failures);
          delayMs = this.#options.restartDelayMs * failures;
        }
      }
      await this.#pause(delayMs);
      if (this.#closed) throw new Error('Канал закрыт, реплика осталась незаконченной');
      if (signal.aborted) return { text: '', stopReason: 'cancelled' };
    }
  }

  /** Отдаёт агенту поручение. null, если Claude недоступен и поручение надо повторить позже. */
  async #prompt() {
    const turn = this.#turn;
    if (turn.stop.signal.aborted) return { text: '', stopReason: 'cancelled' };
    const { pendingTurn, pendingSent } = this.#state;
    this.#save({ pendingSent: true });
    turn.text = '';
    turn.prompting = true;
    try {
      const result = await this.#connection.request('session/prompt', {
        sessionId: this.sessionId, prompt: textBlocks(pendingSent ? recovery(pendingTurn) : pendingTurn),
      });
      const failure = sessionFailure(result);
      if (failure?.category === 'connection') throw new ConnectionLost(failure.title);
      if (failure?.actions.includes('retry')) {
        this.#reportWaiting(failure);
        return null;
      }
      if (failure) throw new Error(failure.title);
      // Так адаптер отвечает и на остановку контейнера.
      if (result.stopReason === 'cancelled' && (this.#closed || !turn.stop.signal.aborted)) throw new ConnectionLost('агента остановили');
      return { text: turn.text, stopReason: result.stopReason };
    } catch (error) {
      // Агент отказал на саму реплику: повторять её незачем.
      if (!isBreak(error)) this.#save({ pendingTurn: null });
      throw error;
    } finally {
      turn.prompting = false;
    }
  }

  /** Прерывание реплики заканчивает ожидание раньше срока. */
  async #pause(delayMs) {
    this.#turn.waiting = true;
    await sleep(delayMs, undefined, { signal: this.#turn.stop.signal }).catch(() => {});
    this.#turn.waiting = false;
  }

  #reportWaiting({ title, details }) {
    const reason = details ? `${title} ${details}` : title;
    this.#dir.log({ type: 'waiting', reason });
    this.emit('waiting', reason);
  }

  async #connect() {
    if (this.connected) return;
    const { id, cwd, command, env, connectTimeoutMs } = this.#options;
    const stderr = this.#dir.openStderr();
    const connection = new AcpConnection({
      command,
      cwd,
      stderr,
      env: { ...env, PATH: `${SHIM_DIR}${path.delimiter}${env.PATH}`, DSH_AGENT_CONTAINER: `dsh-agent-${id}` },
    });
    fs.closeSync(stderr);
    connection.onRequest = answerAgent;
    connection.on('notification', (method, params) => this.#receive(method, params));
    connection.on('closed', () => {
      if (!this.busy && !this.#closed) this.emit('stopped', 'контейнер остановлен');
    });
    this.#connection = connection;
    this.#finishBackground();

    // Прерывание и срок закрывают процесс, и ожидающий запрос падает как при обрыве.
    const { signal } = this.#turn.stop;
    const giveUp = () => connection.close(0);
    const timer = setTimeout(giveUp, connectTimeoutMs);
    signal.addEventListener('abort', giveUp);
    try {
      await this.#openSession(connection);
    } catch (error) {
      // Соединение без открытой сессии следующей реплике не годится.
      await connection.close();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', giveUp);
    }
  }

  async #openSession(connection) {
    const place = { cwd: this.#options.cwd, mcpServers: [] };
    await connection.request('initialize', { protocolVersion: 1, clientCapabilities: CLIENT_CAPABILITIES });
    if (this.sessionId === null || !(await this.#resumeSession(connection, place))) {
      const { sessionId } = await connection.request('session/new', place);
      this.#save({ sessionId, sessionUsed: false, pendingSent: false });
    }
    // То же, что clodik делает в обычном режиме: внутри контейнера вопросов о правах нет.
    await connection.request('session/set_mode', { sessionId: this.sessionId, modeId: 'bypassPermissions' });
  }

  /** false, если сессии ещё нет на диске: Claude записывает её только с первой репликой. */
  async #resumeSession(connection, place) {
    try {
      await connection.request('session/resume', { ...place, sessionId: this.sessionId });
      return true;
    } catch (error) {
      if (error.code !== NOT_FOUND) throw error;
      if (this.#state.sessionUsed) throw new Error(`Сессия Claude ${this.sessionId} не найдена, разговор продолжить нельзя`);
      return false;
    }
  }

  #receive(method, params) {
    if (method !== 'session/update') return;
    this.lastActivityAt = new Date();
    const { update } = params;
    this.#dir.log({ type: 'update', update });
    this.emit('update', update);
    const failure = sessionFailure(update);
    if (failure) {
      this.#reportWaiting(failure);
      if (!this.busy) this.#backgroundFailure = failure.title;
    }
    if (WORK_UPDATES.has(update.sessionUpdate)) {
      this.#backgroundFailure = null;
      if (!this.#state.sessionUsed) this.#save({ sessionUsed: true });
    }
    if (this.#turn) this.#turn.text = extendAnswer(this.#turn.text, update);
    else this.#background = extendAnswer(this.#background, update);
    const origin = update._meta?.['_claude/origin']?.kind;
    if (origin === undefined || origin === 'human') return;
    this.#finishBackground();
    // Claude сдался, а вне реплики повторить некому: об этом узнаёт владелец канала.
    if (this.#backgroundFailure !== null) this.emit('stopped', this.#backgroundFailure);
    this.#backgroundFailure = null;
  }

  #finishBackground() {
    // Новая реплика могла прийти раньше, чем Claude дописал: начало текста здесь, хвост в ней.
    const text = (this.#background + (this.#turn?.text ?? '')).trim();
    this.#background = '';
    if (this.#turn) this.#turn.text = '';
    if (text === '') return;
    this.#dir.writeAnswer(text);
    this.#dir.log({ type: 'message', text });
    this.emit('message', text);
  }

  #open() {
    if (this.#closed) throw new Error('Канал закрыт');
    if (this.busy) throw new Error('Агент уже работает, допиши через steer');
    if (this.#locked) return;
    this.#dir.lock();
    this.#locked = true;
    // Прошлый владелец мог успеть изменить состояние, пока блокировка была у него.
    this.#state = this.#dir.readState();
  }

  #appendToPending(text) {
    this.#save({ pendingTurn: `${this.#state.pendingTurn}\n\n${text}` });
  }

  #save(change) {
    this.#state = { ...this.#state, ...change };
    this.#dir.writeState(this.#state);
  }
}

const IDLE_MESSAGE = 'Агент сейчас не работает, отправь обычную реплику';

/** Сбой связи с API: адаптер кладёт его в _meta и обновлений, и ответа на реплику. */
const sessionFailure = ({ _meta }) => _meta?.jetbrains?.air?.sessionFailure;

/** Сбой, после которого помогает новый процесс с той же сессией. Без входа в Claude он не поможет. */
const isBreak = (error) => error instanceof ConnectionLost || (error instanceof AcpError && error.code !== AUTH_REQUIRED);

const textBlocks = (text) => [{ type: 'text', text }];

/** Поручение повторяем: агент мог умереть раньше, чем записал его в сессию. */
const recovery = (text) => `${RECOVERY_TEXT}\n\nПоследнее поручение:\n${text}`;

/** Слова до и после вызова инструмента: разные абзацы. */
function extendAnswer(text, { sessionUpdate, content }) {
  if (sessionUpdate === 'agent_message_chunk') return text + (content.text ?? '');
  if (sessionUpdate === 'tool_call' && text !== '' && !text.endsWith('\n\n')) return `${text}\n\n`;
  return text;
}

function answerAgent(method, { options }) {
  if (method !== 'session/request_permission') return undefined;
  const allow = options.find(({ kind }) => kind === 'allow_once') ?? options.find(({ kind }) => kind === 'allow_always');
  return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } };
}
