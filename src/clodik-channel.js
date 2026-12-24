import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { AcpConnection, ConnectionLost } from './acp-connection.js';
import { WorkerDir } from './worker-dir.js';

export const RECOVERY_TEXT = 'Связь прервалась, проверь состояние и продолжай.';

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

  constructor({
    id, cwd, root = path.join(os.homedir(), '.dsh-agent/workers'), command = ['clodik', '--acp'], env = process.env, restartDelayMs = 2000,
  }) {
    super();
    this.#options = { id, cwd, command, env, restartDelayMs };
    this.#dir = new WorkerDir(root, id);
    this.#state = this.#dir.readState();
  }

  get busy() {
    return this.#turn !== null;
  }

  get connected() {
    return this.#connection?.connected ?? false;
  }

  get sessionId() {
    return this.#state.sessionId;
  }

  /** Отправляет реплику и ждёт итогового ответа. Обрывы внутри переживает сама. */
  async ask(text) {
    this.#assertIdle();
    this.#lock();
    this.#save({ pendingTurn: text });
    this.#dir.log({ type: 'ask', text });
    return this.#runTurn(text, text);
  }

  /** Доводит реплику, которую прошлый канал не успел закончить. */
  async resumePending() {
    this.#assertIdle();
    this.#lock();
    const { sessionId, pendingTurn } = this.#state;
    if (pendingTurn === null) return null;
    return this.#runTurn(pendingTurn, sessionId === null ? pendingTurn : recovery(pendingTurn));
  }

  /** Дописывает в идущую реплику, не дожидаясь её конца. */
  async steer(text) {
    if (!this.busy || !this.connected) throw new Error('Агент сейчас не работает, отправь обычную реплику');
    this.#dir.log({ type: 'steer', text });
    await this.#connection.request('_session/steering', { sessionId: this.sessionId, prompt: textBlocks(text) });
  }

  interrupt() {
    if (this.busy && this.connected) this.#connection.notify('session/cancel', { sessionId: this.sessionId });
  }

  /** Незаконченная реплика остаётся в состоянии, её доведёт resumePending следующего канала. */
  async close() {
    this.#closed = true;
    await this.#connection?.close();
    if (this.#locked) this.#dir.unlock();
    this.#locked = false;
  }

  async #runTurn(text, firstPrompt) {
    this.#turn = { text: '' };
    try {
      const answer = await this.#promptUntilAnswered(text, firstPrompt);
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

  async #promptUntilAnswered(text, firstPrompt) {
    let prompt = firstPrompt;
    let failures = 0;
    for (;;) {
      const startedAt = Date.now();
      let prompted = false;
      try {
        await this.#connect();
        this.#turn.text = '';
        prompted = true;
        const { stopReason } = await this.#connection.request('session/prompt', { sessionId: this.sessionId, prompt: textBlocks(prompt) });
        return { text: this.#turn.text, stopReason };
      } catch (error) {
        if (!(error instanceof ConnectionLost)) {
          // Агент отказал на саму реплику: доводить её после перезапуска незачем.
          if (prompted) this.#save({ pendingTurn: null });
          throw error;
        }
        if (this.#closed) throw new Error('Канал закрыт, реплика осталась незаконченной');
        if (prompted) prompt = recovery(text);
        failures = Date.now() - startedAt >= STABLE_MS ? 1 : failures + 1;
        if (failures > MAX_FAILURES) throw new Error(`Агент не поднялся три раза подряд: ${error.message}`);
        this.#dir.log({ type: 'restart', attempt: failures, reason: error.message });
        this.emit('restart', failures);
        await sleep(this.#options.restartDelayMs * failures);
      }
    }
  }

  async #connect() {
    if (this.#closed) throw new Error('Канал закрыт');
    if (this.connected) return;
    const { id, cwd, command, env } = this.#options;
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
    this.#connection = connection;
    try {
      await this.#openSession(connection);
    } catch (error) {
      // Соединение без открытой сессии следующей реплике не годится.
      await connection.close();
      throw error;
    }
  }

  async #openSession(connection) {
    const { cwd } = this.#options;
    await connection.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const place = { cwd, mcpServers: [] };
    if (this.sessionId === null) {
      const { sessionId } = await connection.request('session/new', place);
      this.#save({ sessionId, cwd });
    } else {
      await connection.request('session/resume', { ...place, sessionId: this.sessionId });
    }
    // То же, что clodik делает в обычном режиме: внутри контейнера вопросов о правах нет.
    await connection.request('session/set_mode', { sessionId: this.sessionId, modeId: 'bypassPermissions' });
  }

  #receive(method, params) {
    if (method !== 'session/update') return;
    this.lastActivityAt = new Date();
    const { update } = params;
    this.#dir.log({ type: 'update', update });
    if (this.#turn) this.#turn.text = extendAnswer(this.#turn.text, update);
    this.emit('update', update);
  }

  #assertIdle() {
    if (this.#closed) throw new Error('Канал закрыт');
    if (this.busy) throw new Error('Агент уже работает, допиши через steer');
  }

  #lock() {
    if (this.#locked) return;
    this.#dir.lock();
    this.#locked = true;
    // Прошлый владелец мог успеть изменить состояние, пока блокировка была у него.
    this.#state = this.#dir.readState();
  }

  #save(change) {
    this.#state = { ...this.#state, ...change };
    this.#dir.writeState(this.#state);
  }
}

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
