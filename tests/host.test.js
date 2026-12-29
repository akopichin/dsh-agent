import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { Host } from '../src/host.js';
import { redact } from '../src/host-process.js';
import { Store } from '../src/store.js';

const wait = async (check) => { while (!check()) await new Promise((resolve) => { setTimeout(resolve, 5); }); };

/** Настоящий репозиторий с локальным origin, поддельны только Telegram и ведущий. */
function setup(t, { timeoutMs } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-host-')));
  const base = path.join(root, 'work');
  const repo = path.join(base, 'proj');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'origin.git')]);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', path.join(root, 'origin.git'));
  const commit = (text) => { git('commit', '-q', '--allow-empty', '-m', text); return git('rev-parse', 'HEAD'); };
  const env = { root, base, repo, git, commit, replies: [], claude: [], shown: [], sent: [], removed: [], asked: [] };
  commit('начало');
  git('push', '-q', 'origin', 'main');
  git('switch', '-q', '-c', 'feat');
  env.sha = commit('новое');
  const telegram = {
    async send(text, signal, { buttons = [] } = {}) {
      env.sent.push(text);
      if (buttons.length > 0) env.asked.push({ text, buttons, message: env.sent.length });
      return { message_id: env.sent.length };
    },
    async removeButtons(id) { env.removed.push(id); },
  };
  env.open = () => {
    env.store = new Store(path.join(root, 'state.db'));
    env.host = new Host({ store: env.store, telegram, base, timeoutMs, notifyLeader: (task, text) => env.replies.push(text), notifyClaude: (text) => env.claude.push(text), showAsk: (ask) => env.shown.push(ask), taskFolder: ({ id }) => path.join(root, 'tasks', id ?? 'claude'), log: (text) => env.replies.push(`СБОЙ ${text}`) });
    env.host.start();
  };
  env.close = async () => { await env.host.close(); env.store.close(); };
  env.open();
  env.task = env.store.createTask({ title: 'проба', cwd: repo, worker: 'codex' }, 'дело');
  env.remote = (ref) => execFileSync('git', ['ls-remote', path.join(root, 'origin.git'), ref], { encoding: 'utf8' }).split('\t')[0];
  env.run = (command) => env.host.run(env.task, { repo, command });
  env.order = (command) => env.host.runForClaude({ repo, command });
  env.press = (index, key) => env.host.decide(env.asked[index].buttons[0].data.split(':')[1], key);
  t.after(async () => { await env.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return env;
}

test('чтение выполняется сразу, вывод приходит ведущему и в журнал', async (t) => {
  const env = setup(t);
  assert.match(await env.run('git log --oneline -1'), /Запущено/);
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /код 0\]\n\n\$ git log --oneline -1\n\n\w+ новое/);
  assert.equal(env.sent.length, 0);
  assert.equal(fs.readdirSync(path.join(env.root, 'tasks', env.task.id, 'commands')).length, 1);
});

test('push ждёт кнопки и отправляет показанный коммит, даже если ветка ушла вперёд', async (t) => {
  const env = setup(t);
  assert.match(await env.run('git push -u origin feat'), /Нужно разрешение/);
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, new RegExp(`git push -u origin feat\\n\\nrefs/heads/feat ← ${env.sha.slice(0, 8)} «новое»`));
  assert.deepEqual(env.asked[0].buttons.map(({ label }) => label), ['Разрешить один раз', 'До конца задачи', 'Отклонить']);
  assert.equal(env.remote('refs/heads/feat'), '');
  assert.equal(env.host.busy(env.task.id), true);
  env.commit('ещё новее');
  assert.equal(env.press(0, 'once'), true);
  assert.equal(env.press(0, 'once'), false);
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/feat'), env.sha);
  assert.deepEqual(env.removed, [1]);
  assert.match(env.sent[1], /📤 Выполнено: git push -u origin feat/);
  assert.equal(env.host.busy(env.task.id), false);
  await env.run('git push origin feat');
  await wait(() => env.asked.length === 2);
});

test('отказ и выдуманный ответ ничего не выполняют', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  await wait(() => env.asked.length === 1);
  assert.equal(env.press(0, 'always'), false);
  assert.equal(env.press(0, 'reject'), true);
  assert.match(env.replies[0], /владелец отклонил/);
  assert.equal(env.press(0, 'once'), false);
  assert.equal(env.remote('refs/heads/feat'), '');
  await assert.rejects(env.run('git push -f origin main'), /запрещены всегда/);
  await assert.rejects(env.run('git push origin нет'), /Нет такой ветки/);
});

test('«до конца задачи» действует на ветки этой задачи и проекта, но не на main', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  await wait(() => env.asked.length === 1);
  env.press(0, 'task');
  await wait(() => env.replies.length === 1);
  const second = env.commit('второй');
  assert.match(await env.run('git push origin feat'), /Запущено/);
  await wait(() => env.replies.length === 2);
  assert.equal(env.remote('refs/heads/feat'), second);
  assert.match(await env.run('git push origin feat:main'), /Нужно разрешение/);
  const other = env.store.createTask({ title: 'другая', cwd: env.repo, worker: 'codex' }, 'x');
  assert.match(await env.host.run(other, { repo: env.repo, command: 'git push origin feat' }), /Нужно разрешение/);
  env.host.taskEnded(env.task.id);
  assert.equal(env.store.grantsIn('active').length, 0);
  assert.equal(env.host.pending().length, 1);
});

test('договорённость действует только после «Да» и отменяется', async (t) => {
  const env = setup(t);
  await env.host.propose(null, env.repo, ['push_branch', 'push_main']);
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, /Всегда.*push рабочих веток, push в основную ветку/);
  assert.match(await env.run('git push origin feat'), /Нужно разрешение/);
  assert.equal(env.press(0, 'yes'), true);
  assert.match(await env.run('git push origin feat:main'), /Запущено/);
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/main'), env.sha);
  assert.match(env.host.agreements(), /push в основную ветку, proj, всегда/);
  env.host.cancelAgreement(env.store.grantsIn('active')[0].id);
  assert.match(await env.run('git push origin feat:main'), /Нужно разрешение/);
  await assert.rejects(env.host.propose(null, env.repo, ['ask']), /только об этом/);
});

test('незнакомое выполняется после кнопки, «всегда» запоминает точный текст', async (t) => {
  const env = setup(t);
  await env.run('echo один');
  await env.run('echo abc | tr -d b; exit 3');
  await wait(() => env.asked.length === 2);
  assert.deepEqual(env.asked[1].buttons.map(({ label }) => label), ['Разрешить один раз', 'Отклонить']);
  env.press(1, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /код 3\][^]*\nac/);
  env.press(0, 'always');
  await wait(() => env.replies.length === 2);
  assert.match(await env.run('echo один'), /Запущено/);
  assert.match(await env.run('echo один два'), /Нужно разрешение/);
});

test('«всегда» для вида команды действует с другими аргументами, но не на составную команду', async (t) => {
  const env = setup(t);
  await env.run('git commit --allow-empty -m "первый"');
  await wait(() => env.asked.length === 1);
  assert.deepEqual(env.asked[0].buttons.map(({ label }) => label), ['Разрешить один раз', 'Всегда в проекте: git commit …', 'Отклонить']);
  env.press(0, 'always');
  await wait(() => env.replies.length === 1);
  assert.match(env.host.agreements(), /git commit …, .*всегда/);
  assert.match(await env.run('git commit --allow-empty -m "второй"'), /Запущено/);
  await wait(() => env.replies.length === 2);
  assert.match(await env.run('git commit --allow-empty -m "третий" && ls'), /Нужно разрешение/);
});

test('чужая папка, не репозиторий, пауза и остановленная задача', async (t) => {
  const env = setup(t);
  fs.symlinkSync(env.root, path.join(env.base, 'наружу'));
  await assert.rejects(env.host.run(env.task, { repo: path.join(env.base, 'наружу'), command: 'git status' }), /только внутри/);
  await assert.rejects(env.host.run(env.task, { repo: `${env.repo}/нет`, command: 'git status' }), /Нет папки/);
  fs.mkdirSync(path.join(env.base, 'пусто'));
  await assert.rejects(env.host.run(env.task, { repo: path.join(env.base, 'пусто'), command: 'git status' }), /не репозиторий/);
  env.store.paused = true;
  await assert.rejects(env.run('git status'), /\/stop/);
  env.store.paused = false;
  env.store.setStatus(env.task.id, 'stopped');
  await assert.rejects(env.run('git status'), /остановлена/);
});

test('долгая команда останавливается вместе с потомками', async (t) => {
  const env = setup(t, { timeoutMs: 300 });
  await env.run('sleep 30 & sleep 30; echo конец');
  await wait(() => env.asked.length === 1);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /не закончилась[^]*остановлено/);
});

test('перезапуск: кнопка работает, прерванная команда не повторяется, дошедший push узнаётся', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  await wait(() => env.store.commandsIn('waiting')[0].message !== null);
  await env.close();
  env.open();
  assert.equal(env.asked.length, 1);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  const row = { task: env.task.id, repo: 'r', folder: env.repo, question: '', state: 'running' };
  const push = [{ src: 'feat', dst: 'refs/heads/feat', sha: env.sha }];
  env.store.addCommand({ ...row, command: 'push дошёл', plan: { needs: ['push_branch'], push } });
  env.store.addCommand({ ...row, command: 'push пропал', plan: { needs: ['push_branch'], push: [{ ...push[0], dst: 'refs/heads/x' }] } });
  env.store.addCommand({ ...row, command: 'make', plan: { needs: ['ask'], push: [] } });
  await env.close();
  env.replies.length = 0;
  env.open();
  await wait(() => env.replies.length === 3);
  const outcomes = Object.fromEntries(env.replies.map((text) => [/\$ (.*)/.exec(text)[1], /Mac, (.*)\]/.exec(text)[1]]));
  assert.deepEqual(outcomes, { 'push дошёл': 'выполнена', 'push пропал': 'исход неизвестен', make: 'исход неизвестен' });
});

test('слияние PR закрепляется за коммитом', async (t) => {
  const env = setup(t);
  const bin = path.join(env.root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nif [ "$2" = view ]; then echo '{"title":"Новое","headRefOid":"${env.sha}","baseRefName":"main"}'; else echo "gh $*"; fi\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  await env.run('gh pr merge 12 --squash');
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, /PR «Новое» → main/);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], new RegExp(`gh pr merge 12 --squash --match-head-commit ${env.sha}`));
});

test('через час одно напоминание', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  await wait(() => env.asked.length === 1);
  env.host.remind(Date.now() + 59 * 60_000);
  env.host.remind(Date.now() + 61 * 60_000);
  env.host.remind(Date.now() + 90 * 60_000);
  assert.equal(env.sent.filter((text) => text.startsWith('⏰')).length, 1);
});

test('похожее на ключи закрывается', () => {
  const text = `ghp_${'a'.repeat(30)} https://user:пароль@host/x 123456789:${'A'.repeat(35)} Bearer abcdefghijklmnop -----BEGIN RSA PRIVATE KEY-----\nxx`;
  assert.equal(redact(text), '[секрет скрыт] https://user:[секрет скрыт]@host/x [секрет скрыт] Bearer [секрет скрыт] [секрет скрыт]');
  assert.equal(redact('abc1234 обычный текст'), 'abc1234 обычный текст');
});

test('сверка называет чужие изменения, но не свои push', async (t) => {
  const env = setup(t);
  fs.mkdirSync(path.join(env.root, 'tasks', env.task.id), { recursive: true });
  assert.match(await env.host.otherChanges(env.task), /не удалось/);
  await env.host.remember(env.task);
  await env.run('git push origin feat:main');
  await wait(() => env.asked.length === 1);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.equal(await env.host.otherChanges(env.task), '');
  env.git('tag', 'v9');
  env.git('push', '-q', 'origin', 'v9');
  env.git('branch', '-f', 'main', 'feat');
  assert.equal(await env.host.otherChanges(env.task), 'Кроме моих push за это время изменилось: refs/heads/main, origin refs/tags/v9.');
  fs.rmSync(path.join(env.root, 'origin.git'), { recursive: true });
  assert.match(await env.host.otherChanges(env.task), /не удалось/);
});

test('перезапись показывает прежний коммит и не трогает чужой новый', async (t) => {
  const env = setup(t);
  env.git('push', '-q', 'origin', 'feat');
  env.git('commit', '-q', '--amend', '--allow-empty', '-m', 'переписано');
  const mine = env.git('rev-parse', 'HEAD');
  await env.run('git push --force-with-lease origin feat');
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, new RegExp(`Перезапишет refs/heads/feat, сейчас там ${env.sha.slice(0, 8)}`));
  const foreign = env.git('commit-tree', '-p', env.sha, '-m', 'чужое', 'HEAD^{tree}');
  env.git('push', '-q', 'origin', `${foreign}:refs/heads/feat`);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /stale info/);
  assert.equal(env.remote('refs/heads/feat'), foreign);
  await env.run('git push -f origin feat');
  await wait(() => env.asked.length === 2);
  env.press(1, 'once');
  await wait(() => env.replies.length === 2);
  assert.equal(env.remote('refs/heads/feat'), mine);
});

test('удаление показывает, что пропадёт, и не трогает новый коммит', async (t) => {
  const env = setup(t);
  env.git('push', '-q', 'origin', 'feat');
  await env.run('git push origin --delete feat');
  await env.run('git push origin :feat');
  await wait(() => env.asked.length === 2);
  assert.match(env.asked[0].text, new RegExp(`Удалит refs/heads/feat, сейчас там ${env.sha.slice(0, 8)}`));
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/feat'), '');
});

test('тег, релиз и незнакомая команда не выполняются на сменившемся коммите', async (t) => {
  const env = setup(t);
  await env.run('git tag v2');
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, new RegExp(`Сейчас в ней: feat, ${env.sha.slice(0, 8)} «новое»`));
  env.commit('ещё');
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /не выполнена[^]*сменился коммит/);
  assert.equal(env.git('tag'), '');
  await env.run('git tag v2');
  await wait(() => env.asked.length === 2);
  env.press(1, 'once');
  await wait(() => env.replies.length === 2);
  assert.equal(env.git('tag'), 'v2');
});

test('повтор той же команды не создаёт второго вопроса', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  assert.match(await env.run('git push origin feat'), /уже спросил/);
  assert.equal(env.host.pending().length, 1);
  await wait(() => env.store.commandsIn('waiting')[0].message !== null);
  const fresh = env.commit('исправление');
  assert.match(await env.run('git push origin feat'), /Нужно разрешение/);
  assert.equal(env.host.pending().length, 1);
  await wait(() => env.asked.length === 2);
  assert.deepEqual(env.removed, [1]);
  assert.equal(env.press(0, 'once'), false);
  env.press(1, 'once');
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/feat'), fresh);
});

test('в соседнем worktree та же команда спрашивается отдельно, удалённая папка не держит задачу', async (t) => {
  const env = setup(t);
  const other = path.join(env.base, 'other');
  env.git('worktree', 'add', '-q', other, 'main');
  await env.run('make x');
  assert.match(await env.host.run(env.task, { repo: other, command: 'make x' }), /Нужно разрешение/);
  await wait(() => env.asked.length === 2);
  fs.rmSync(other, { recursive: true });
  env.press(1, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /не выполнена[^]*больше нет/);
  env.press(0, 'reject');
  assert.equal(env.host.busy(env.task.id), false);
});

test('переменные окружения и встроенные команды работают через оболочку', async (t) => {
  const env = setup(t);
  await env.run('НЕТ=1 echo x');
  await env.run('A=5 printenv A');
  await wait(() => env.asked.length === 2);
  env.press(1, 'once');
  await wait(() => env.replies.length === 1);
  assert.match(env.replies[0], /код 0\][^]*\n5$/);
});

test('потомок в своей сессии не держит команду дольше предела', async (t) => {
  const env = setup(t, { timeoutMs: 200 });
  await env.run(`node -e "require('child_process').spawn('sleep', ['4'], { detached: true, stdio: 'inherit' })"`);
  await wait(() => env.asked.length === 1);
  const started = Date.now();
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.ok(Date.now() - started < 2000);
  assert.equal(env.host.busy(env.task.id), false);
});

test('теги не уходят вместе с веткой, непривычная основная ветка узнаётся с сервера', async (t) => {
  const env = setup(t);
  env.git('config', 'push.followTags', 'true');
  env.git('tag', '-a', 'v3', '-m', 'v3');
  env.git('push', '-q', '--no-follow-tags', 'origin', 'main:develop');
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/develop'], { cwd: path.join(env.root, 'origin.git') });
  env.store.addGrant({ repo: path.join(env.repo, '.git'), actions: ['push_branch'], state: 'active' });
  assert.match(await env.run('git push origin feat:develop'), /Нужно разрешение/);
  assert.match(await env.run('git push origin feat'), /Запущено/);
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/feat'), env.sha);
  assert.equal(env.remote('refs/tags/v3'), '');
});

test('команда Claude: кнопка на каждую, уходит показанный коммит, итог получает Claude', async (t) => {
  const env = setup(t);
  env.store.paused = true;
  await env.order('git push origin feat');
  await env.order('git push origin feat');
  await wait(() => env.asked.length === 1);
  assert.match(env.asked[0].text, new RegExp(`^💬 Claude: 🔐[^]*git push origin feat\\n\\nrefs/heads/feat ← ${env.sha.slice(0, 8)} «новое»`));
  assert.deepEqual(env.asked[0].buttons.map(({ label }) => label), ['Выполнить', 'Отклонить']);
  assert.deepEqual(env.shown, [{ id: env.host.pending()[0].id, text: '🔐 git push origin feat\nПроект: proj' }]);
  assert.equal(env.press(0, 'task'), false);
  assert.equal(env.remote('refs/heads/feat'), '');
  env.commit('ещё новее');
  assert.equal(env.press(0, 'once'), true);
  await wait(() => env.claude.length === 1);
  assert.equal(env.remote('refs/heads/feat'), env.sha);
  assert.match(env.claude[0], /^\[команда на Mac, код 0\]/);
  assert.deepEqual(env.replies, []);
  assert.equal(fs.readdirSync(path.join(env.root, 'tasks', 'claude', 'commands')).length, 1);
});

test('команда Claude: короткое сообщение предупреждает, что ветка будет перезаписана или удалена', async (t) => {
  const env = setup(t);
  env.git('push', '-q', 'origin', 'feat');
  await env.order('git push -f origin feat');
  await env.order('git push origin --delete feat');
  const was = `сейчас там ${env.sha.slice(0, 8)}`;
  assert.match(env.shown[0].text, new RegExp(`\\n⚠️ Перезапишет refs/heads/feat, ${was}$`));
  assert.match(env.shown[1].text, new RegExp(`\\n⚠️ Удалит refs/heads/feat, ${was}$`));
  await wait(() => env.asked.length === 2);
});

test('команда Claude: договорённости не действуют, чтение тоже спрашивает, отказ и запрет доходят', async (t) => {
  const env = setup(t);
  await env.host.propose(null, env.repo, ['push_branch']);
  await wait(() => env.asked.length === 1);
  env.press(0, 'yes');
  await env.order('git push origin feat');
  await wait(() => env.asked.length === 2);
  await env.order('git status');
  await wait(() => env.asked.length === 3);
  assert.deepEqual(env.asked[2].buttons.map(({ label }) => label), ['Выполнить', 'Отклонить']);
  env.press(1, 'reject');
  assert.match(env.claude[0], /владелец отклонил/);
  assert.equal(env.remote('refs/heads/feat'), '');
  await assert.rejects(env.order('git push -f origin main'), /запрещены всегда/);
});

test('команда Claude: сменился коммит или перезапустился DSH', async (t) => {
  const env = setup(t);
  await env.order('echo привет');
  await wait(() => env.asked.length === 1);
  env.commit('ещё новее');
  env.press(0, 'once');
  await wait(() => env.claude.length === 1);
  assert.match(env.claude[0], /не выполнена[^]*сменился коммит/);
  await env.order('echo привет');
  await wait(() => env.asked.length === 2);
  await env.close();
  env.open();
  env.press(1, 'once');
  await wait(() => env.claude.length === 2);
  assert.match(env.claude[1], /код 0[^]*привет/);
});

test('база прежней версии: старые команды остаются, команда без задачи принимается', async (t) => {
  const env = setup(t);
  await env.run('git push origin feat');
  await wait(() => env.asked.length === 1);
  await env.close();
  const db = new DatabaseSync(path.join(env.root, 'state.db'));
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'commands'").get();
  db.exec(`ALTER TABLE commands RENAME TO new_commands; ${sql.replace('task TEXT REFERENCES', 'task TEXT NOT NULL REFERENCES')}; INSERT INTO commands SELECT * FROM new_commands; DROP TABLE new_commands`);
  db.close();
  env.open();
  assert.deepEqual(env.host.pending().map(({ text }) => text), [env.asked[0].text]);
  await env.order('git push origin feat');
  await wait(() => env.asked.length === 2);
  env.press(0, 'once');
  await wait(() => env.replies.length === 1);
  assert.equal(env.remote('refs/heads/feat'), env.sha);
});
