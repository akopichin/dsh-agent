import fs from 'node:fs';
import path from 'node:path';

// Сначала бот ответит и запомнит, что команда прочитана: иначе после запуска Telegram прислал бы её снова.
const DELAY_MS = 3000;
// Сторож просыпается раз в минуту.
const WATCHDOG_MS = 150_000;

/**
 * Перезапуск DSH по просьбе владельца. Закрывает и открывает его watchdog.sh, когда увидит файл restart:
 * если сторож не работает, DSH остаётся открытым.
 */
export class Restart {
  #file;
  #running;
  #tell;
  #delayMs;
  #watchdogMs;
  #timer = null;

  /** running() возвращает тексты команд, которые сейчас выполняются на Mac. tell(текст) пишет владельцу. */
  constructor({ root, running, tell, delayMs = DELAY_MS, watchdogMs = WATCHDOG_MS }) {
    this.#file = path.join(root, 'restart');
    this.#running = running;
    this.#tell = tell;
    this.#delayMs = delayMs;
    this.#watchdogMs = watchdogMs;
    // Просьба прошлого запуска уже выполнена или устарела.
    fs.rmSync(this.#file, { force: true });
  }

  /** word: now перезапускает, даже если выполняется команда. */
  ask(word) {
    if (word !== undefined && word !== 'now') return 'Напиши /restart или /restart now.';
    const running = this.#running();
    if (running.length > 0 && word !== 'now') {
      return `Сейчас на Mac выполняется:\n${running.join('\n')}\n\nПерезапуск её оборвёт, сама она не повторится. Дождись конца или напиши /restart now`;
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#request(), this.#delayMs);
    return '🔁 Перезапускаю DSH. Вернусь через минуту-две.';
  }

  close() {
    clearTimeout(this.#timer);
  }

  #request() {
    fs.writeFileSync(this.#file, '');
    this.#timer = setTimeout(() => {
      fs.rmSync(this.#file, { force: true });
      this.#tell('⚠️ DSH не перезапущен: сторож не отозвался. Поставь его на Mac командой ./install-watchdog.sh в папке dsh-agent.');
    }, this.#watchdogMs);
  }
}
