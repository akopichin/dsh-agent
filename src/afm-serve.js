import fs from 'node:fs';

const TIMEOUT_MS = 30_000;
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const HELLO = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-agent', version: '1' } };

/** afm отказал по существу. Обрыв связи выглядит иначе: это обычная ошибка. */
export class AfmRefusal extends Error {
  constructor({ code, message }) {
    super(message);
    this.code = code;
  }
}

/** Клиент MCP к afm serve. Его поднимает панель AFM, адрес меняется с каждым запуском. */
export class AfmServe {
  #hostFile;
  #signal;
  #session = { endpoint: null, id: null };
  #lastId = 0;

  /** signal обрывает вызовы, когда закрывается DSH. */
  constructor({ hostFile, signal = new AbortController().signal }) {
    this.#hostFile = hostFile;
    this.#signal = signal;
  }

  /** Вызывает инструмент afm и возвращает его ответ. */
  async tool(name, args = {}, { timeoutMs = TIMEOUT_MS } = {}) {
    const endpoint = this.#endpoint();
    if (this.#session.endpoint !== endpoint) await this.#open(endpoint);
    let response = await this.#call(name, args, timeoutMs);
    if (response.status === 404) {
      // afm serve перезапустился и не знает сессию, вызов он не выполнял.
      await this.#open(endpoint);
      response = await this.#call(name, args, timeoutMs);
    }
    const { result, error } = await answerOf(response);
    if (error) throw new Error(`afm serve: ${error.message}`);
    if (!result.isError) return result.structuredContent;
    throw new AfmRefusal(result.structuredContent ?? { message: result.content[0].text });
  }

  #endpoint() {
    try {
      return JSON.parse(fs.readFileSync(this.#hostFile, 'utf8')).endpoint;
    } catch {
      throw new Error('afm serve не запущен. Открой панель AFM в DSH');
    }
  }

  async #open(endpoint) {
    this.#session = { endpoint: null, id: null };
    const response = await this.#post(endpoint, null, { id: this.#nextId(), method: 'initialize', params: HELLO });
    await answerOf(response);
    const id = response.headers.get('mcp-session-id');
    await (await this.#post(endpoint, id, { method: 'notifications/initialized' })).text();
    this.#session = { endpoint, id };
  }

  #call(name, args, timeoutMs) {
    const { endpoint, id } = this.#session;
    return this.#post(endpoint, id, { id: this.#nextId(), method: 'tools/call', params: { name, arguments: args } }, timeoutMs);
  }

  async #post(endpoint, session, message, timeoutMs = TIMEOUT_MS) {
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: session ? { ...HEADERS, 'mcp-session-id': session } : HEADERS,
        body: JSON.stringify({ jsonrpc: '2.0', ...message }),
        signal: AbortSignal.any([this.#signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      throw new Error(`afm serve не отвечает (${error.cause?.code ?? error.name}). Проверь панель AFM в DSH`);
    }
  }

  #nextId() {
    this.#lastId += 1;
    return this.#lastId;
  }
}

/** Ответ приходит обычным JSON или потоком событий, где перед ним бывают уведомления. */
async function answerOf(response) {
  const text = await response.text();
  if (!response.ok) throw new Error(`afm serve ответил ${response.status}: ${text.slice(0, 200)}`);
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return JSON.parse(text);
  const messages = [...text.matchAll(/^data: (.+)$/gm)].map(([, data]) => JSON.parse(data));
  const answer = messages.find((message) => message.result || message.error);
  if (!answer) throw new Error('afm serve оборвал ответ');
  return answer;
}
