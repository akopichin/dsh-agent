import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const shimDir = fileURLToPath(new URL('../bin/shim', import.meta.url));

function runShim(t, args, container) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls');
  // Настоящий docker rm завершается ошибкой, когда контейнера нет.
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n[ "$1" != rm ]\n`, { mode: 0o755 });
  const env = { PATH: `${shimDir}:${dir}:${process.env.PATH}`, ...(container && { DSH_AGENT_CONTAINER: container }) };
  execFileSync('docker', args, { env });
  return fs.readFileSync(calls, 'utf8').trim().split('\n');
}

test('контейнер получает имя, старый с тем же именем убирается', (t) => {
  const [rm, run, ...rest] = runShim(t, ['run', '--rm', 'clodik:local', '--acp'], 'dsh-agent-w1');
  assert.equal(rm, 'rm -f dsh-agent-w1');
  assert.match(run, /^run --name dsh-agent-w1 --env GIT_CONFIG_COUNT=7 .*--rm clodik:local --acp$/);
  assert.deepEqual(rest, []);
});

test('без имени и для других команд ничего не меняется', (t) => {
  assert.deepEqual(runShim(t, ['run', '--rm', 'image'], null), ['run --rm image']);
  assert.deepEqual(runShim(t, ['build', '.'], 'dsh-agent-w1'), ['build .']);
});

test('адрес для push заблокирован, для fetch прежний', (t) => {
  const [, run] = runShim(t, ['run', 'image'], 'dsh-agent-w1');
  const gitEnv = Object.fromEntries([...run.matchAll(/--env (\S+?)=(\S+)/g)].map(([, name, value]) => [name, value]));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  // Чужой ~/.gitconfig с insteadOf не должен мешать запрету.
  fs.writeFileSync(path.join(repo, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: { PATH: process.env.PATH, HOME: repo, ...gitEnv }, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const url of ['git@github.com:a/b.git', 'ssh://git@host/a.git', 'https://github.com/a/b.git', 'https://host/a.git', '/srv/a.git']) {
    git('remote', 'add', 'origin', url);
    assert.match(git('remote', 'get-url', '--push', 'origin'), /^push-blocked:\/\//, url);
    assert.doesNotMatch(git('remote', 'get-url', 'origin'), /push-blocked/, url);
    git('remote', 'remove', 'origin');
  }
});

test('у каждого агента свой контейнер, чужие не трогаются', (t) => {
  const calls = ['dsh-agent-a', 'dsh-agent-b'].map((name) => runShim(t, ['run', 'image'], name));
  assert.deepEqual(calls.map(([rm]) => rm), ['rm -f dsh-agent-a', 'rm -f dsh-agent-b']);
  assert.deepEqual(calls.map(([, run]) => run.match(/--name (\S+)/)[1]), ['dsh-agent-a', 'dsh-agent-b']);
});
