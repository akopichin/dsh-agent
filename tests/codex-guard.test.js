import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Background } from '../src/background.js';
import { guardCodex, guardedEnv, needsOwner, refusalFor } from '../src/codex-guard.js';

test('push, gh и публикации из терминала отклоняются, обычная работа нет', () => {
  for (const command of ['git push origin main', 'cd x && git -C . push', 'sh -c "git push"', 'gh pr merge 5', 'make release-minor main', 'npm publish', 'docker push a/b']) {
    assert.match(refusalFor(command) ?? '', /host_run/, command);
  }
  for (const command of ['git commit -m "исправлен push"', 'git stash push', 'git fetch origin', 'make test', 'npm test', 'docker build .', 'ls high']) {
    assert.equal(refusalFor(command), null, command);
  }
});

test('push из скрипта не проходит, fetch и commit работают', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [bare, repo] = [path.join(root, 'bare'), path.join(root, 'repo')];
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q', '--bare', bare);
  git('clone', '-q', bare, repo);
  fs.writeFileSync(path.join(root, 'push.sh'), 'git push origin HEAD:main\n');
  const env = { ...process.env, ...guardedEnv(path.join(root, 'cache')) };
  const run = (...argv) => spawnSync(argv[0], argv.slice(1), { cwd: repo, env, encoding: 'utf8' });
  assert.equal(run('git', '-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-q', '--allow-empty', '-m', 'x').status, 0);
  assert.notEqual(run('sh', path.join(root, 'push.sh')).status, 0);
  assert.equal(run('git', 'fetch', 'origin').status, 0);
  assert.equal(git('-C', bare, 'branch').toString(), '');
});

test('ограничения получают только Codex и его подагенты', async () => {
  const requests = [];
  const listeners = {};
  const cleanups = [];
  const shell = { resolve(request) { requests.push(request); return request; } };
  const { resolve } = shell;
  const ctx = { shell, on: (name, listener) => { listeners[name] = listener; }, effect: (start) => cleanups.push(start()) };
  guardCodex(ctx, (id) => id === 'codex');
  const decide = (id, command, name = 'bash') => listeners['tools/pre-execute']({ name, arguments: { command }, agent: { session: { id } } }, async () => ({ kind: 'allow' }));
  assert.equal((await decide('codex', 'git push')).kind, 'deny');
  assert.equal((await decide('codex', 'git push', 'host_run')).kind, 'allow');
  assert.equal((await decide('мой разговор', 'git push')).kind, 'allow');
  assert.equal((await decide('codex', '', 'mcp__github__create_issue')).kind, 'ask');
  assert.equal((await decide('мой разговор', '', 'mcp__github__create_issue')).kind, 'allow');
  // Владелец разрешает первую программу, дальше до конца задачи не спрашиваем.
  const step = (name, callId, rootCallId = 'c1') => listeners['tools/pre-execute']({ name, callId, rootCallId, arguments: {}, agent: { session: { id: 'codex' } } }, async () => ({ kind: 'allow' }));
  assert.equal((await step('cua_run_code', 'c1')).kind, 'ask');
  assert.equal((await step('cua_run_code', 'c0', 'c0')).kind, 'ask');
  assert.equal((await step('cua', 'c1:ptc:1')).kind, 'allow');
  assert.equal((await step('cua_run_code', 'c2', 'c2')).kind, 'allow');
  assert.equal((await step('mcp__github__create_issue', 'c3', 'c3')).kind, 'ask');
  assert.equal(shell.resolve({ command: 'x', dshEnv: { DSH_SESSION_ID: 'codex' } }).env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(shell.resolve({ command: 'x', dshEnv: { DSH_SESSION_ID: 'другой' } }).env, undefined);
  assert.equal(shell.resolve({ command: 'x' }).env, undefined);
  cleanups.forEach((stop) => stop());
  assert.equal(shell.resolve, resolve);
});

test('фоновая работа считается и останавливается вместе с подагентами', () => {
  const agent = (id, status, root) => ({ id, status, root, session: { id } });
  const root = agent('codex', 'running');
  const agents = [root, agent('п1', 'running', root), agent('п2', 'idle', root), agent('чужой', 'running')];
  const stopped = [];
  const services = {
    agents: { list: () => agents, get: (id) => agents.find((one) => one.id === id) },
    subagents: { rootOf: (one) => one.root ?? one, interruptByUser: (id) => stopped.push(id) },
    jobs: { list: () => [{ id: 'j1', status: 'running' }, { id: 'j2', status: 'completed' }], kill: (id) => { stopped.push(id); throw new Error('уже'); } },
  };
  const background = new Background({ get: (name) => services[name] });
  assert.equal(background.rootOf('п1'), 'codex');
  assert.equal(background.rootOf('неизвестный'), 'неизвестный');
  assert.deepEqual(background.count('codex'), { helpers: 1, commands: 1 });
  background.stop('codex');
  assert.deepEqual(stopped, ['п1', 'j1']);
});

test('без кнопки идёт только явное чтение', () => {
  for (const name of ['bash', 'edit', 'mcp__github__get_issue', 'mcp__github__github_list_prs', 'mcp__docs__searchPages', 'mcp__x__load_tools']) assert.equal(needsOwner(name), false, name);
  for (const name of ['cua', 'cua_run_code', 'mcp__github__merge_pull_request', 'mcp__db__query', 'mcp__browser__click', 'mcp__x__get_and_delete', 'mcp__x__findAndUpdate', 'mcp__long__get_something_0123456789ab']) assert.equal(needsOwner(name), true, name);
});
