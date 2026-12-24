import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTick } from 'node:timers/promises';

const METHOD_NOT_FOUND = -32601;

/** Агент ответил на запрос ошибкой. Процесс жив, повторять подключение незачем. */
export class AcpError extends Error {
  constructor({ code, message }) {
    super(message);
    this.code = code;
  }
}

/** Процесс агента завершился или не запустился. */
export class ConnectionLost extends Error {}

/** JSON-RPC по строкам с одним процессом агента. */
export class AcpConnection extends EventEmitter {
  /** Отвечает на запросы агента. undefined означает, что метод не поддерживается. */
  onRequest = () => undefined;

  #child;
  #exited;
  #lost = null;
  #lastId = 0;
  #pending = new Map();
  #tail = '';
  #received = Promise.resolve();

  constructor({ command: [program, ...args], cwd, env, stderr }) {
    super();
    this.#child = spawn(program, args, { cwd, env, stdio: ['pipe', 'pipe', stderr] });
    this.#child.stdout.setEncoding('utf8').on('data', (chunk) => this.#read(chunk));
    // Запись в умерший процесс: о самой смерти сообщит событие close.
    this.#child.stdin.on('error', () => {});
    this.#exited = new Promise((resolve) => {
      // Сначала разбираем всё, что агент успел написать перед смертью.
      const finish = (reason) => this.#received.then(() => {
        this.#lose(reason);
        resolve();
      });
      this.#child.on('error', (error) => finish(`агент не запустился: ${error.message}`));
      this.#child.on('close', (code, signal) => finish(`агент завершился (${signal ?? `код ${code}`})`));
    });
  }

  get connected() {
    return this.#lost === null;
  }

  request(method, params) {
    if (this.#lost) return Promise.reject(this.#lost);
    this.#lastId += 1;
    const id = this.#lastId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  notify(method, params) {
    this.#send({ method, params });
  }

  /** Закрытый stdin просит агента выйти самому. Не вышел за graceMs: SIGTERM, затем SIGKILL. */
  async close(graceMs = 5000) {
    this.#child.stdin.end();
    const timers = [
      setTimeout(() => this.#child.kill('SIGTERM'), graceMs),
      setTimeout(() => this.#child.kill('SIGKILL'), graceMs + 5000),
    ];
    await this.#exited;
    timers.forEach(clearTimeout);
  }

  #send(message) {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  // readline не подходит: он режет строку и на U+2028, который JSON не экранирует.
  #read(chunk) {
    const lines = (this.#tail + chunk).split('\n');
    this.#tail = lines.pop();
    for (const line of lines) {
      const message = parse(line);
      if (message) this.#received = this.#received.then(() => this.#receive(message));
    }
  }

  async #receive({ id, method, params, result, error }) {
    if (method === undefined) {
      const waiting = this.#pending.get(id);
      this.#pending.delete(id);
      if (error) waiting?.reject(new AcpError(error));
      else waiting?.resolve(result);
      // Кто ждал ответ, должен закончить с ним раньше, чем придёт следующее сообщение.
      await nextTick();
    } else if (id === undefined) {
      this.emit('notification', method, params);
    } else {
      const answer = this.onRequest(method, params);
      this.#send(answer === undefined
        ? { id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${method}` } }
        : { id, result: answer });
    }
  }

  #lose(reason) {
    if (this.#lost) return;
    this.#lost = new ConnectionLost(reason);
    for (const { reject } of this.#pending.values()) reject(this.#lost);
    this.#pending.clear();
    this.emit('closed');
  }
}

/** Посторонний вывод в stdout не должен ронять канал. */
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
