import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { keepHeartbeat } from '../src/heartbeat.js';

const SCRIPT = fileURLToPath(new URL('../watchdog.sh', import.meta.url));

/** Настоящий watchdog.sh, а open, pgrep, kill, curl и sysctl поддельные. */
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, name);
  const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : '');
  fs.mkdirSync(file('bin'));
  const program = (name, body) => fs.writeFileSync(file(`bin/${name}`), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  program('pgrep', `echo "$2" >> ${file('pgrep.log')}; [ -f ${file('running')} ] && echo 4242`);
  program('open', `echo "$*" >> ${file('opened')}; touch ${file('running')}`);
  program('curl', `cat >> ${file('curl.stdin')}; for a; do echo "$a" >> ${file('curl.args')}; done; [ ! -f ${file('offline')} ]`);
  program('sysctl', `echo "{ sec = $(cat ${file('boot')}), usec = 1 } Thu"`);
  program('xargs', `cat > /dev/null; echo "$*" >> ${file('killed')}; rm -f ${file('running')}`);
  program('sleep', ':');
  fs.writeFileSync(file('token'), 'секрет\n');
  fs.writeFileSync(file('chat'), '7\n');
  fs.writeFileSync(file('boot'), '100');
  let active = 0;
  const env = {
    root, file, read,
    beat: () => { env.close = keepHeartbeat({ root, telegram: { tokenFile: file('token'), chatIdFile: file('chat'), apiBase: 'https://tg' }, unfinished: () => active, program: '/Applications/My App.app/Contents/MacOS/x' }); },
    tasks: (count) => { active = count; },
    run: (times = 1) => { for (let i = 0; i < times; i += 1) execFileSync('sh', [SCRIPT, root, '5'], { env: { PATH: `${file('bin')}:${process.env.PATH}`, HOME: root } }); },
    running: (yes) => (yes ? fs.writeFileSync(file('running'), '') : fs.rmSync(file('running'), { force: true })),
    opened: () => read('opened').split('\n').filter(Boolean).length,
    told: () => read('curl.args').split('\n').filter((line) => line.startsWith('text=')),
  };
  return env;
}

test('упавший DSH поднимается, токен не попадает в параметры программы', (t) => {
  const env = setup(t);
  env.run();
  assert.equal(env.opened(), 0);
  env.beat();
  env.run();
  assert.equal(env.read('opened'), '-g /Applications/My App.app\n');
  assert.match(env.told()[0], /DSH упал\. Поднял/);
  assert.match(env.read('curl.stdin'), /https:\/\/tg\/botсекрет\/sendMessage"\ndata-urlencode = "chat_id=7"/);
  assert.doesNotMatch(env.read('curl.args'), /секрет/);
  env.run(3);
  assert.equal(env.opened(), 1);
});

test('закрытый владельцем DSH сторож не трогает, после перезагрузки поднимает ради задач', (t) => {
  const env = setup(t);
  env.beat();
  env.close();
  env.run(2);
  assert.equal(env.opened(), 0);
  fs.writeFileSync(env.file('boot'), '99999999999');
  env.run();
  assert.equal(env.opened(), 0);
  env.tasks(2);
  env.beat();
  env.close();
  env.run();
  assert.match(env.told()[0], /перезагрузился/);
  env.beat();
  assert.equal(env.read('closed'), '');
});

test('зависший DSH перезапускается один раз, свежая отметка сбрасывает счёт', (t) => {
  const env = setup(t);
  env.beat();
  env.running(true);
  env.run(5);
  fs.writeFileSync(env.file('heartbeat'), env.read('heartbeat').replace(/^\d+/, '1'));
  env.run(5);
  assert.equal(env.read('killed'), '');
  env.run();
  assert.equal(env.read('killed'), 'kill -9\n');
  assert.equal(env.opened(), 1);
  assert.match(env.told()[0], /завис/);
  env.run(30);
  assert.equal(env.opened(), 1);
  assert.equal(env.told().length, 2);
  assert.match(env.told()[1], /не ожил/);
});

test('плагин выключен в работающем DSH: это не зависание', (t) => {
  const env = setup(t);
  env.beat();
  env.running(true);
  env.close();
  env.run(12);
  assert.equal(env.read('killed'), '');
  assert.equal(env.told().length, 0);
});

test('не больше трёх запусков в час, без сети сторож работает дальше', (t) => {
  const env = setup(t);
  env.beat();
  fs.writeFileSync(env.file('offline'), '');
  for (let i = 0; i < 6; i += 1) { env.running(false); env.run(); }
  assert.equal(env.opened(), 3);
  assert.equal(env.told().length, 4);
  assert.match(env.told()[3], /больше трёх раз/);
  fs.writeFileSync(env.file('watchdog/starts'), '1\n2\n3\n');
  env.run();
  assert.equal(env.opened(), 4);
});
