import { randomUUID } from 'node:crypto';

import { COMPUTER_REASON } from './codex-guard.js';

const ALLOW = 'Разрешить один раз';
const ALLOW_TASK = 'Разрешить на всю задачу';
const REJECT = 'Отклонить';
const BUTTON = /^(question|approval):([\w-]+):(\d+)$/;
// Длиннее с телефона не прочитать, а разрешать непрочитанное нельзя.
const DETAILS_LIMIT = 10_000;

/** Вопросы агента владельцу. Ответить можно в Telegram или в Desktop, засчитывается первый ответ. */
export class OwnerQuestions {
  #telegram;
  /** Открытые вопросы: id → { kind, text, options, answer(value), sentAt }. text видит Desktop. */
  #open = new Map();
  #closed = new AbortController();

  constructor(telegram) {
    this.#telegram = telegram;
  }

  get waiting() {
    return this.#open.size > 0;
  }

  /** Бот останавливается: открытые вопросы остаются в Desktop. */
  close() {
    this.#closed.abort();
  }

  /** Разрешение на действие: только кнопкой, чтобы случайное «да» ничего не разрешило. author: кто просит, если не сам помощник. */
  approve(request, next, author) {
    const details = toolArguments(request);
    const allow = request.reason === COMPUTER_REASON ? ALLOW_TASK : ALLOW;
    const shown = details !== '' && details.length <= DETAILS_LIMIT;
    const compose = (what) => [`🔐 ${author ? `${author}. ` : ''}Разрешить ${request.toolName}?`, request.reason, what].filter(Boolean).join('\n\n');
    const text = compose(shown ? details : 'Здесь не могу показать, что именно будет сделано. Разрешить можно только в Desktop.');
    // В Desktop длинное видно целиком. Чего не видно и там, разрешить можно только в разговоре самого агента.
    const desktop = details === ''
      ? { text: compose('Что именно будет сделано, видно только в разговоре этого агента. Разрешить можно там.'), options: [REJECT] }
      : { text: compose(details), options: [allow, REJECT] };
    const options = shown ? [allow, REJECT] : [REJECT];
    return this.#either(request, next, async (signal) => {
      const { option } = await this.#ask({ kind: 'approval', text, options, desktop, plain: true }, signal);
      return option === allow ? 'allowed-once' : 'rejected';
    });
  }

  /** Вопрос самого плагина. Возвращает нажатую кнопку, текстом на него не ответить. */
  async confirm(text, options, signal) {
    const { option } = await this.#ask({ kind: 'approval', text, options, plain: true }, signal);
    return option;
  }

  /** Вопросы задаются по одному. Ответ: кнопка или свой текст. */
  answer(request, next, author) {
    return this.#either(request, next, async (signal) => {
      const answers = [];
      for (const { id, intent, options = [], ...question } of request.questions) {
        const kind = intent?.kind === 'approval' ? 'approval' : 'question';
        const reply = await this.#ask({ kind, text: questionText(question, options, author), options: options.map(({ label }) => label) }, signal);
        answers.push(reply.option === undefined ? { id, selected: [], custom: reply.text } : { id, selected: [reply.option] });
      }
      return { answers };
    });
  }

  /** Текст отвечает на вопрос, только если написан после него. false: это обычная реплика. */
  takeText({ text, date }) {
    const question = [...this.#open.values()].find(({ kind, sentAt }) => kind === 'question' && date > sentAt);
    question?.answer({ text });
    return question !== undefined;
  }

  /** Для Desktop: [{ id, text, options, custom }]. custom: можно ответить своим текстом. */
  pending() {
    return [...this.#open].map(([id, { kind, text, desktop }]) => ({
      id, text, options: desktop.map((label) => ({ key: label, label })), custom: kind === 'question',
    }));
  }

  /** Ответ из Desktop: key кнопки или свой text. Закрытый вопрос и чужой ответ ничего не меняют. */
  decide({ id, key, text }) {
    const question = this.#open.get(id);
    if (question?.desktop.includes(key)) question.answer({ option: key });
    else if (question?.kind === 'question' && text) question.answer({ text });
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
    const phone = askOwner(AbortSignal.any([signal, this.#closed.signal]));
    const desktop = Promise.resolve().then(next);
    try {
      return await Promise.race([
        // Telegram отказал: остаётся Desktop.
        phone.catch((error) => (signal.aborted ? Promise.reject(error) : desktop)),
        // Desktop закрыт: остаётся Telegram.
        desktop.then(
          (answer) => (answer === 'unavailable' ? phone.catch(() => answer) : answer),
          (error) => (error.code === 'NO_PROVIDER' ? phone.catch(() => Promise.reject(error)) : Promise.reject(error)),
        ),
      ]);
    } finally {
      settled.abort();
    }
  }

  async #ask({ kind, text, options, desktop = { text, options }, plain = false }, signal) {
    const id = randomUUID();
    const question = { kind, text: desktop.text, options, desktop: desktop.options, sentAt: Infinity };
    const reply = new Promise((resolve, reject) => {
      question.answer = resolve;
      this.#open.set(id, question);
      signal.addEventListener('abort', () => {
        this.#open.delete(id);
        reject(signal.reason);
      }, { once: true });
    });
    // Вопрос могут закрыть, пока он ещё отправляется.
    reply.catch(() => {});
    let sent;
    try {
      signal.throwIfAborted();
      const buttons = options.map((label, index) => ({ label, data: `${kind}:${id}:${index}` }));
      sent = await this.#telegram.send(text, signal, { buttons, plain });
      question.sentAt = sent.date;
      return await reply;
    } finally {
      this.#open.delete(id);
      if (sent && options.length > 0) this.#telegram.removeButtons(sent.message_id);
    }
  }
}

function questionText({ question, detail }, options, author) {
  const described = options.filter(({ description }) => description).map(({ label, description }) => `• **${label}**: ${description}`);
  return [`❓ ${author ? `${author}: ` : ''}${question}`, detail, described.join('\n'), 'Нажми кнопку или ответь текстом.'].filter(Boolean).join('\n\n');
}

/** Что именно агент собирается сделать: аргументы вызова из журнала сессии. */
function toolArguments({ agent, callId }) {
  const messages = agent.session.snapshotEvents().filter(({ type }) => type === 'assistant/message');
  const call = messages.flatMap(({ data }) => data.message.content).findLast(({ type, id }) => type === 'tool-call' && id === callId);
  if (call === undefined) return '';
  return typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments, null, 2);
}
