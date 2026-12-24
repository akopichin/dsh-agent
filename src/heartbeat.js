import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EVERY_MS = 60_000;

/**
 * Отметка для watchdog.sh, что плагин жив. Пока есть незаконченные задачи, не даёт Mac уснуть от сети.
 * telegram: { tokenFile, chatIdFile, apiBase }, unfinished() возвращает число задач.
 * Возвращает функцию для выгрузки плагина: если это не падение, сторож DSH больше не поднимает.
 */
export function keepHeartbeat({ root, telegram, unfinished, log = () => {}, host = process, everyMs = EVERY_MS }) {
  const closed = path.join(root, 'closed');
  const file = path.join(root, 'heartbeat');
  const [, app = ''] = /^(.*?\.app)\/Contents\//.exec(host.execPath) ?? [];
  let awake = null;
  const beat = () => {
    try {
      const tasks = unfinished();
      const lines = [Date.now(), host.pid, app, tasks, telegram.tokenFile, telegram.chatIdFile, telegram.apiBase];
      fs.writeFileSync(`${file}.tmp`, `${lines.join('\n')}\n`);
      fs.renameSync(`${file}.tmp`, file);
      const needed = process.platform === 'darwin' && tasks > 0;
      if (needed) awake ??= stayAwake(() => { awake = null; });
      else awake?.kill();
    } catch (error) {
      log(`отметка для сторожа: ${error.message}`);
    }
  };

  // DSH выгружает плагины и при своём падении: сам он тогда завершается с ошибкой, а при гибели окна рвётся связь с ним.
  let crashed = false;
  const onCrash = () => { crashed = true; };
  const crashEvents = ['uncaughtExceptionMonitor', 'unhandledRejection'];
  for (const event of crashEvents) host.prependListener(event, onCrash);

  fs.rmSync(closed, { force: true });
  beat();
  const timer = setInterval(beat, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    for (const event of crashEvents) host.off(event, onCrash);
    beat();
    awake?.kill();
    if (crashed || host.connected === false) return;
    try {
      fs.writeFileSync(closed, '');
    } catch (error) {
      log(`отметка о выходе: ${error.message}`);
    }
  };
}

function stayAwake(onEnd) {
  const child = spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', onEnd).on('exit', onEnd);
  return child;
}
