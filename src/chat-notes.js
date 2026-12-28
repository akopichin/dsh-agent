/** По этому типу client.js рисует запись, модель её не получает. */
const NOTE = 'plugin:dsh-agent/message';

/** Показывает в разговоре помощника сообщения, которые прошли мимо него: владелец пишет Claude и агентам напрямую. */
export class ChatNotes {
  #session;
  #load;
  #log;
  #waiting = [];

  /** session() возвращает открытый разговор помощника или undefined. */
  constructor({ session, log = () => {}, load = () => import('@deepseek-ai/dsh-session-store') }) {
    this.#session = session;
    this.#log = log;
    this.#load = load;
  }

  add({ from, to, text }) {
    this.#waiting.push({ from, to, text });
    return this.flush();
  }

  /** Записывает накопленное. Пока разговор не открыт, записи ждут. */
  async flush() {
    try {
      const { appendPluginRecord } = await this.#load();
      const session = this.#session();
      if (!session) return;
      for (const note of this.#waiting.splice(0)) appendPluginRecord(session, NOTE, note);
    } catch (error) {
      // Само сообщение уже доставлено, без записи оно лишь не видно в Desktop.
      this.#waiting = [];
      this.#log(`сообщение не показано в разговоре помощника: ${error.message}`);
    }
  }
}
