import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { keepHeartbeat } from '../src/heartbeat.js';

const SCRIPT = fileURLToPath(new URL('../watchdog.sh', import.meta.url));
const APP = '/Applications/My App (1).app';
const PID = 4242;

/** Настоящий watchdog.sh, а open, pgrep, xargs, curl и sysctl поддельные. pgrep ищет по списку процессов в файле ps. */
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, name);
  const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '');
  const window = `1 ${APP}/Contents/MacOS/DSH\n`;
  const plugins = (pid = PID) => `${pid} ${APP}/Contents/MacOS/DSH --x ${APP}/Contents/Resources/dsh-desktop-host/lib/index.js\n`;
  fs.mkdirSync(file('bin'));
  const program = (name, body) => fs.writeFileSync(file(`bin/${name}`), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  program('pgrep', `while read -r pid line; do printf '%s\\n' "$line" | grep -qE -- "$2" && echo "$pid" && found=1; done < ${file('ps')}; [ -n "\${found:-}" ]`);
  program('open', `echo "$*" >> ${file('opened')}; cp ${file('ps.new')} ${file('ps')}`);
  program('curl', `[ ! -f ${file('offline')} ] || exit 6; cat >> ${file('curl.stdin')}; for a; do echo "$a" >> ${file('curl.args')}; case $a in text@*) cat "\${a#text@}" >> ${file('told')};; esac; done`);
  program('sysctl', `echo "{ sec = $(cat ${file('boot')}), usec = 1 } Thu"`);
  program('xargs', `cat > /dev/null; echo "$*" >> ${file('killed')}; : > ${file('ps')}`);
  program('sleep', ':');
  fs.writeFileSync(file('token'), 'секрет\n');
  fs.writeFileSync(file('chat'), '7\n');
  fs.writeFileSync(file('boot'), '100');
  fs.writeFileSync(file('ps'), '');
  fs.writeFileSync(file('ps.new'), window + plugins(5000));
  let active = 0;
  const env = {
    file, read, window, plugins,
    host: Object.assign(new EventEmitter(), { pid: PID, execPath: `${APP}/Contents/MacOS/DSH`, connected: true }),
    beat: () => { env.close = keepHeartbeat({ root, telegram: { tokenFile: file('token'), chatIdFile: file('chat'), apiBase: 'https://tg' }, unfinished: () => active, host: env.host }); },
    /** Плагин подал новую отметку. */
    mark: (value) => fs.writeFileSync(file('heartbeat'), read('heartbeat').replace(/^\d+/, String(value))),
    tasks: (count) => { active = count; },
    ps: (text) => fs.writeFileSync(file('ps'), text),
    run: (times = 1) => { for (let i = 0; i < times; i += 1) execFileSync('sh', [SCRIPT, root, '5'], { env: { PATH: `${file('bin')}:${process.env.PATH}`, HOME: root } }); },
    opened: () => read('opened').split('\n').filter(Boolean).length,
    told: () => read('told').split('\n').filter(Boolean),
  };
  return env;
}

test('упавший DSH поднимается, токен не попадает в параметры программы', (t) => {
  const env = setup(t);
  env.run();
  assert.equal(env.opened(), 0);
  env.beat();
  env.run();
  assert.equal(env.read('opened'), `-g ${APP}\n`);
  assert.deepEqual(env.told(), ['🔁 DSH упал. Поднял его снова.']);
  assert.match(env.read('curl.stdin'), /https:\/\/tg\/botсекрет\/sendMessage"\ndata-urlencode = "chat_id=7"/);
  assert.doesNotMatch(env.read('curl.args'), /секрет/);
  env.run(2);
  assert.equal(env.opened(), 1);
});

test('выгрузка при падении не выглядит как обычный выход', (t) => {
  const env = setup(t);
  for (const crash of [
    () => env.host.emit('uncaughtExceptionMonitor', new Error('сбой')),
    () => env.host.emit('unhandledRejection', new Error('сбой')),
    () => { env.host.connected = false; },
  ]) {
    env.beat();
    crash();
    env.close();
    assert.equal(fs.existsSync(env.file('closed')), false);
  }
  env.host.connected = true;
  env.beat();
  env.close();
  assert.equal(fs.existsSync(env.file('closed')), true);
  assert.equal(env.host.listenerCount('unhandledRejection'), 0);
  env.beat();
  assert.equal(fs.existsSync(env.file('closed')), false);
});

test('закрытый владельцем DSH сторож не трогает, после перезагрузки поднимает ради задач', (t) => {
  const env = setup(t);
  env.beat();
  env.close();
  env.run(2);
  fs.writeFileSync(env.file('boot'), '99999999999');
  env.run();
  // Mac выключился раньше, чем плагин выгрузился.
  env.beat();
  env.run();
  assert.equal(env.opened(), 0);
  env.tasks(2);
  env.beat();
  env.close();
  env.run();
  assert.match(env.told()[0], /перезагрузился/);
});

test('зависший DSH перезапускается один раз, свежая отметка сбрасывает счёт', (t) => {
  const env = setup(t);
  env.beat();
  env.ps(env.window + env.plugins());
  env.run(5);
  env.mark(1_000_000);
  env.run(5);
  assert.equal(env.read('killed'), '');
  env.run();
  assert.equal(env.read('killed'), 'kill -9\n');
  assert.equal(env.opened(), 1);
  env.run(30);
  assert.equal(env.opened(), 1);
  assert.deepEqual(env.told(), ['🔁 DSH завис. Поднял его снова.', '🆘 DSH перезапущен, но помощник в нём не ожил. Больше его не трогаю, посмотри сам.']);
});

test('процесс плагинов умер, окно живо: DSH перезапускается, не дожидаясь часа', (t) => {
  const env = setup(t);
  env.beat();
  env.ps(env.window);
  env.run(3);
  assert.equal(env.opened(), 0);
  env.run();
  assert.equal(env.opened(), 1);
  assert.match(env.told()[0], /осталось только окно/);
});

test('DSH работает без плагина: сторож сообщает один раз и не трогает его', (t) => {
  const env = setup(t);
  env.beat();
  env.ps(env.window + env.plugins(777));
  env.run(30);
  assert.equal(env.read('killed'), '');
  assert.deepEqual(env.told(), ['⚠️ DSH работает, но помощник в нём выключен. Сам я его не трогаю.']);
  // Владелец закрыл DSH, в котором помощника нет.
  env.ps('');
  env.run(3);
  assert.equal(env.opened(), 0);
});

test('после трёх запусков за час сторож сдаётся до часа спокойной работы, сообщения ждут сети', (t) => {
  const env = setup(t);
  env.beat();
  fs.writeFileSync(env.file('offline'), '');
  const crash = (times) => { for (let i = 0; i < times; i += 1) { env.ps(''); env.run(); } };
  crash(6);
  fs.writeFileSync(env.file('watchdog/starts'), '1\n2\n3\n');
  crash(3);
  assert.equal(env.opened(), 3);
  assert.equal(env.told().length, 0);
  fs.rmSync(env.file('offline'));
  env.run();
  assert.equal(env.told().length, 4);
  assert.match(env.told()[3], /больше его не поднимаю/);
  // Владелец открыл DSH сам, плагины снова упали: окно с ошибкой остаётся.
  env.ps(env.window);
  env.run(8);
  assert.equal(env.read('killed'), '');
  assert.equal(env.told().length, 4);
  env.ps(env.window + env.plugins());
  env.mark(2_000_000);
  env.run();
  crash(1);
  assert.equal(env.opened(), 4);
});

test('/restart: DSH перезапускается один раз и не идёт в счёт падений', (t) => {
  const env = setup(t);
  env.beat();
  fs.mkdirSync(env.file('watchdog'));
  fs.writeFileSync(env.file('watchdog/starts'), Array(3).fill(`${Math.floor(Date.now() / 1000)}\n`).join(''));
  env.ps(env.window + env.plugins());
  fs.writeFileSync(env.file('restart'), '');
  env.run();
  assert.equal(env.read('killed'), 'kill -9\n');
  assert.equal(env.opened(), 1);
  assert.deepEqual(env.told(), ['🔁 Ты попросил перезапустить DSH. Поднял его снова.']);
  env.run(3);
  assert.equal(env.opened(), 1);
  assert.equal(fs.existsSync(env.file('watchdog/gave-up')), false);
});

test('/restart: закрытый владельцем DSH сторож не открывает', (t) => {
  const env = setup(t);
  env.beat();
  env.close();
  fs.writeFileSync(env.file('restart'), '');
  env.run(2);
  assert.equal(env.opened(), 0);
});
