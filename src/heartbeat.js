import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EVERY_MS = 60_000;

/**
 * Отметка для watchdog.sh, что плагин жив. Пока есть незаконченные задачи, не даёт Mac уснуть от сети.
 * telegram: { tokenFile, chatIdFile, apiBase }, unfinished() возвращает число задач.
 * Возвращает функцию для обычного выхода: после неё сторож DSH не поднимает.
 */
export function keepHeartbeat({ root, telegram, unfinished, log = () => {}, program = process.execPath, everyMs = EVERY_MS }) {
  const closed = path.join(root, 'closed');
  const file = path.join(root, 'heartbeat');
  const [, app = ''] = /^(.*?\.app)\/Contents\//.exec(program) ?? [];
  let awake = null;
  const beat = () => {
    try {
      const lines = [Date.now(), process.pid, app, telegram.tokenFile, telegram.chatIdFile, telegram.apiBase];
      fs.writeFileSync(`${file}.tmp`, `${lines.join('\n')}\n`);
      fs.renameSync(`${file}.tmp`, file);
      const needed = process.platform === 'darwin' && unfinished() > 0;
      if (needed) awake ??= stayAwake(() => { awake = null; });
      else awake?.kill();
    } catch (error) {
      log(`отметка для сторожа: ${error.message}`);
    }
  };
  fs.rmSync(closed, { force: true });
  beat();
  const timer = setInterval(beat, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    awake?.kill();
    fs.writeFileSync(closed, `${Math.floor(Date.now() / 1000)}\n${unfinished()}\n`);
  };
}

function stayAwake(onEnd) {
  const child = spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', onEnd).on('exit', onEnd);
  return child;
}
