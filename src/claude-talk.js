import { CLAUDE_MARK } from './mailbox.js';
import { agentName } from './tasks.js';

const PASS = 'Передать';
const REJECT = 'Отклонить';
const UNTIL_END = 'До конца задачи без вопросов';
const ALWAYS = 'Всегда без вопросов';
// Длиннее с телефона не прочитать, а разрешать непрочитанное нельзя.
const TEXT_LIMIT = 10_000;

/** Адресат в claude-mail.sh, когда номер агента не указан. */
const MAIN = 'main';

/** Сообщения Claude помощнику и агентам: каждое показывается владельцу, пока он не разрешит писать без вопросов. */
export class ClaudeTalk {
  #tasks;
  #store;
  #confirm;
  #report;
  #journal;
  #signal;

  /** confirm(текст, кнопки, signal) возвращает нажатую кнопку, report(текст) отвечает Claude от имени плагина. */
  constructor({ tasks, store, confirm, report, journal, signal }) {
    this.#tasks = tasks;
    this.#store = store;
    this.#confirm = confirm;
    this.#report = report;
    this.#journal = journal;
    this.#signal = signal;
  }

  /** Ошибка наружу выходит только при остановке DSH: тогда письмо остаётся в ящике и вопрос повторится. */
  async pass({ to, text }) {
    try {
      await this.#pass(to, text);
    } catch (error) {
      if (this.#signal.aborted) throw error;
      this.#report(`[сообщение для ${to} не передано]\n\n${error.message}`);
    }
  }

  async #pass(to, text) {
    if (text === '') throw new Error('Текст пустой');
    if (text.length > TEXT_LIMIT) throw new Error('Текст слишком длинный, владелец не сможет его прочитать. Сократи его');
    if (this.#tasks.paused) throw new Error('Владелец остановил новые поручения командой /stop');
    const task = to === MAIN ? null : this.#tasks.byNumber(to);
    const name = task ? agentName(task) : 'помощнику';
    // Постоянное разрешение писать помощнику не должно открывать дорогу к агентам, поэтому действия разные.
    const grant = { task: task?.id ?? null, repo: '', action: task ? 'talk' : 'talk_main' };
    if (!this.#store.isGranted({ ...grant, commands: [] })) {
      const free = task ? UNTIL_END : ALWAYS;
      const answer = await this.#confirm(`${CLAUDE_MARK} 📨 передать ${name}?\n\n${text}`, [PASS, free, REJECT], this.#signal);
      if (answer === REJECT) throw new Error('Владелец отклонил. Не повторяй и не ищи обход');
      if (answer === free) this.#store.addGrant({ task: grant.task, repo: '', actions: [grant.action], state: 'active' });
    }
    await this.#tasks.hearClaude(task, text);
    this.#journal.add({ from: 'Claude', to: task ? name : 'Помощник', text });
  }
}
