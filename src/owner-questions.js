import { randomUUID } from 'node:crypto';

const ALLOW = 'Разрешить один раз';
const REJECT = 'Отклонить';
const BUTTON = /^(question|approval):([\w-]+):(\d+)$/;
const DETAILS_LIMIT = 2500;

/** Вопросы агента владельцу. Ответить можно в Telegram или в Desktop, засчитывается первый ответ. */
export class OwnerQuestions {
  #telegram;
  /** Открытые вопросы: id → { kind, options, answer(value) }. */
  #open = new Map();

  constructor(telegram) {
    this.#telegram = telegram;
  }

  get waiting() {
    return this.#open.size > 0;
  }

  /** Разрешение на действие: только кнопкой, чтобы случайное «да» ничего не разрешило. */
  approve(request, next) {
    const details = toolArguments(request).slice(0, DETAILS_LIMIT);
    const text = [`🔐 Разрешить ${request.toolName}?`, request.reason, details && `\`\`\`\n${details}\n\`\`\``].filter(Boolean).join('\n\n');
    return this.#either(request, next, async (signal) => {
      const { option } = await this.#ask({ kind: 'approval', text, options: [ALLOW, REJECT] }, signal);
      return option === ALLOW ? 'allowed-once' : 'rejected';
    });
  }

  /** Вопросы задаются по одному. Ответ: кнопка или свой текст. */
  answer(request, next) {
    return this.#either(request, next, async (signal) => {
      const answers = [];
      for (const { id, intent, options = [], ...question } of request.questions) {
        const kind = intent?.kind === 'approval' ? 'approval' : 'question';
        const reply = await this.#ask({ kind, text: questionText(question, options), options: options.map(({ label }) => label) }, signal);
        answers.push(reply.option === undefined ? { id, selected: [], custom: reply.text } : { id, selected: [reply.option] });
      }
      return { answers };
    });
  }

  /** Текст владельца отвечает на открытый вопрос. false: вопроса нет, это обычная реплика. */
  takeText(text) {
    const question = [...this.#open.values()].find(({ kind }) => kind === 'question');
    question?.answer({ text });
    return question !== undefined;
  }

  /** Нажатая кнопка. closed: вопрос уже закрыт, например перезапуском. */
  takeButton(data) {
    const [, kind, id, index] = BUTTON.exec(data) ?? [];
    const question = this.#open.get(id);
    question?.answer({ option: question.options[index] });
    return { kind, closed: question === undefined };
  }

  async #either(request, next, askOwner) {
    const settled = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, settled.signal]) : settled.signal;
    // Тот же запрос уходит в Desktop: этот сигнал закроет там карточку, если ответ пришёл из Telegram.
    request.signal = signal;
    const phone = askOwner(signal);
    try {
      return await Promise.race([phone, desktopAnswer(next, phone)]);
    } finally {
      settled.abort();
    }
  }

  async #ask({ kind, text, options }, signal) {
    const id = randomUUID();
    const reply = new Promise((resolve, reject) => {
      this.#open.set(id, { kind, options, answer: resolve });
      signal.addEventListener('abort', () => {
        this.#open.delete(id);
        reject(signal.reason);
      }, { once: true });
    });
    // Вопрос могут закрыть, пока он ещё отправляется.
    reply.catch(() => {});
    let messageId;
    try {
      signal.throwIfAborted();
      const buttons = options.map((label, index) => ({ label, data: `${kind}:${id}:${index}` }));
      messageId = await this.#telegram.send(text, signal, buttons);
      return await reply;
    } finally {
      this.#open.delete(id);
      if (messageId && options.length > 0) this.#telegram.removeButtons(messageId);
    }
  }
}

/** Если Desktop закрыт, ответа оттуда не будет: остаётся Telegram. */
async function desktopAnswer(next, phone) {
  try {
    const answer = await next();
    return answer === 'unavailable' ? await phone : answer;
  } catch (error) {
    if (error.code === 'NO_PROVIDER') return phone;
    throw error;
  }
}

function questionText({ question, detail }, options) {
  const described = options.filter(({ description }) => description).map(({ label, description }) => `• **${label}**: ${description}`);
  return [`❓ ${question}`, detail, described.join('\n'), 'Нажми кнопку или ответь текстом.'].filter(Boolean).join('\n\n');
}

/** Что именно агент собирается сделать: аргументы вызова из журнала сессии. */
function toolArguments({ agent, callId }) {
  const messages = agent.session.snapshotEvents().filter(({ type }) => type === 'assistant/message');
  const call = messages.flatMap(({ data }) => data.message.content).findLast(({ type, id }) => type === 'tool-call' && id === callId);
  if (call === undefined) return '';
  return typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments, null, 2);
}
