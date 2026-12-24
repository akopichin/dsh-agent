import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AfmRefusal } from '../src/afm-serve.js';
import { Reports } from '../src/reports.js';
import { Store } from '../src/store.js';
import { Watcher } from '../src/watcher.js';

const MINUTE = 60_000;
const RUN = { project: 'afm', flow: 'dev.yaml', pipeline: '', text: 'сделай', worktree: '' };

/** Поддельный afm serve с одним раном: повтор request_id возвращает тот же запуск. */
class FakeServe {
  launches = new Map();
  calls = [];
  row = { run_id: 'r1', instance_id: 'i1', liveness: 'active', project_root: '/p', launch: { state: 'ready' }, actions: ['cancel'] };
  pending = [];
  offline = false;

  async tool(name, args = {}) {
    if (this.offline) throw new Error('afm serve не отвечает');
    this.calls.push([name, args]);
    if (this.refuse) throw new AfmRefusal({ code: 'conflict', message: this.refuse });
    if (name === 'afm_run_start') {
      this.launches.set(args.request_id, args);
      if (this.breakAfterStart) { this.breakAfterStart = false; throw new Error('связь оборвалась'); }
      return { instance_id: 'i1' };
    }
    if (name === 'afm_runs_list') return { runs: this.row ? [{ run_id: 'другой', instance_id: 'i0', liveness: 'active' }, this.row] : [] };
    if (name === 'afm_run_status') {
      return { run_id: 'r1', flow_name: 'dev', stages: [{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }], active_stages: ['b'], pending_actions: this.pending };
    }
    return {};
  }

  named(name) { return this.calls.filter(([called]) => called === name).map(([, args]) => args); }
}

function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const env = { store, serve: new FakeServe(), told: [], now: 1_000_000, gh: [], commands: [] };
  env.make = () => new Watcher({
    store,
    serve: env.serve,
    folder: async (repo) => repo,
    run: async (argv, folder) => {
      env.commands.push([argv.join(' '), folder]);
      if (argv[0] === 'git') return argv.at(-1).startsWith('нет') ? { code: 1, output: '' } : { code: 0, output: 'abcdef1234567890\n' };
      if (argv[2] === 'view') return { code: 0, output: `начало ghp_${'a'.repeat(30)} упал тест` };
      return env.gh === null ? { code: 1, output: 'нет сети' } : { code: 0, output: JSON.stringify(env.gh) };
    },
    notifyLeader: (task, text) => env.told.push([task.id, text]),
    now: () => env.now,
  });
  env.watcher = env.make();
  env.task = store.createTask({ title: 'релиз', cwd: '/p' }, 'делай');
  env.last = () => env.told.at(-1)?.[1];
  return env;
}

const failed = { id: 'b:failed', type: 'failed', stage_id: 'b', allowed_actions: ['retry'] };
const approval = { id: 'b:plan', type: 'approval', stage_id: 'b', revision: 'v1', allowed_actions: ['approve', 'revise'] };
const question = { id: 'b:q1', type: 'question', stage_id: 'b', phase: 'planning', question_id: 'q1', question: 'А или Б?', options: ['А', 'Б'], allowed_actions: ['reply'] };

test('ран: стадия идёт молча, падение приходит один раз, после повтора снова', async (t) => {
  const { watcher, serve, task, told, last } = setup(t);
  assert.match(await watcher.startRun(task, RUN), /запускается/);
  assert.deepEqual(Object.keys(serve.named('afm_run_start')[0]).sort(), ['flow', 'mode', 'project', 'request_id', 'task']);
  await watcher.tick();
  assert.equal(told.length, 0);
  assert.equal(watcher.busy(task.id), true);
  assert.deepEqual(watcher.lines(task.id), ['Ран dev: готово 1 из 2, сейчас b']);

  serve.pending = [failed];
  await watcher.tick();
  await watcher.tick();
  assert.equal(told.length, 1);
  assert.match(last(), /b: стадия упала[^]*action: b:failed, можно: retry[^]*\/p\/\.afm\/runs\/r1/);
  assert.equal(watcher.busy(task.id), false);

  await watcher.decide(task, { run: 'r1', action: 'b:failed', decision: 'retry', text: '' });
  assert.deepEqual(serve.named('afm_stage_decide'), [{ run_id: 'r1', stage_id: 'b', decision: 'retry' }]);
  await watcher.tick();
  assert.equal(told.length, 2);
});

test('ответы рану берут фазу и ревизию из его состояния, чужая задача ответить не может', async (t) => {
  const { watcher, serve, store, task } = setup(t);
  await watcher.startRun(task, RUN);
  serve.pending = [question, approval];
  await watcher.tick();
  await watcher.decide(task, { run: 'r1', action: 'b:q1', decision: 'reply', text: 'Б' });
  assert.deepEqual(serve.named('afm_interaction_reply'), [{ run_id: 'r1', stage_id: 'b', phase: 'planning', question_id: 'q1', answer: 'Б', from_options: true }]);
  await assert.rejects(watcher.decide(task, { run: 'r1', action: 'b:plan', decision: 'retry', text: '' }), /approve, revise/);
  await assert.rejects(watcher.decide(task, { run: 'r1', action: 'нет', decision: 'retry', text: '' }), /уже не ждёт/);

  serve.pending = [{ ...approval, revision: 'v2' }];
  await assert.rejects(watcher.decide(task, { run: 'r1', action: 'b:plan', decision: 'approve', text: '' }), /изменился/);
  await watcher.tick();
  await watcher.decide(task, { run: 'r1', action: 'b:plan', decision: 'approve', text: '' });
  assert.equal(serve.named('afm_stage_decide')[0].expected_revision, 'v2');

  const other = store.createTask({ title: 'чужая', cwd: '/p' }, 'x');
  await assert.rejects(watcher.decide(other, { run: 'r1', action: 'b:plan', decision: 'approve', text: '' }), /не следит/);
  await assert.rejects(watcher.stopRun(other, 'r1'), /не следит/);
});

test('сбой между запуском и ответом: после перезапуска ран один и под присмотром', async (t) => {
  const env = setup(t);
  env.serve.breakAfterStart = true;
  assert.match(await env.watcher.startRun(env.task, RUN), /Второй раз не запускай/);
  const second = env.make();
  await second.tick();
  await second.tick();
  assert.equal(env.serve.launches.size, 1);
  assert.equal(env.serve.named('afm_run_start').length, 2);
  assert.match(second.lines(env.task.id)[0], /готово 1 из 2/);
});

test('отказ afm сразу виден ведущему, наблюдения не остаётся', async (t) => {
  const { watcher, serve, store, task, told, last } = setup(t);
  serve.refuse = 'unknown project';
  await assert.rejects(watcher.startRun(task, RUN), /unknown project/);
  assert.equal(watcher.busy(task.id), false);
  serve.refuse = null;
  serve.offline = true;
  await watcher.startRun(task, RUN);
  serve.offline = false;
  serve.refuse = 'limit_running';
  await watcher.tick();
  assert.equal(told.length, 1);
  assert.match(last(), /не запустился[^]*limit_running/);
  store.paused = true;
  await assert.rejects(watcher.startRun(task, RUN), /\/stop/);
  await assert.rejects(watcher.startRun(task, { ...RUN, pipeline: 'dev' }), /\/stop|либо/);
});

test('конец рана приходит один раз и освобождает afm', async (t) => {
  const { watcher, serve, task, told, last } = setup(t);
  await watcher.startRun(task, RUN);
  await watcher.tick();
  serve.row = { ...serve.row, outcome: 'finished', actions: ['release'] };
  await watcher.tick();
  await watcher.tick();
  assert.equal(told.length, 1);
  assert.match(last(), /✅ закончен[^]*r1/);
  assert.deepEqual(serve.named('afm_run_release'), [{ run_id: 'r1' }]);
  assert.deepEqual(watcher.lines(task.id), []);
});

test('короткий обрыв связи не беспокоит, долгий сообщает один раз', async (t) => {
  const env = setup(t);
  await env.watcher.startRun(env.task, RUN);
  await env.watcher.tick();
  env.serve.offline = true;
  for (const minutes of [0, 3, 3, 3]) { env.now += minutes * MINUTE; await env.watcher.tick(); }
  assert.equal(env.told.length, 1);
  assert.match(env.last(), /нет связи/);
  env.serve.offline = false;
  await env.watcher.tick();
  env.serve.offline = true;
  await env.watcher.tick();
  env.now += 6 * MINUTE;
  await env.watcher.tick();
  assert.equal(env.told.length, 2);
});

test('за чужим раном можно следить, но не остановить его', async (t) => {
  const { watcher, serve, task } = setup(t);
  await assert.rejects(watcher.watchRun(task, 'нет'), /не знает/);
  await watcher.watchRun(task, 'r1');
  assert.match(await watcher.watchRun(task, 'r1'), /уже слежу/);
  await watcher.tick();
  assert.match(watcher.lines(task.id)[0], /готово 1 из 2/);
  assert.match(await watcher.stopRun(task, 'r1'), /продолжает идти/);
  assert.equal(serve.named('afm_run_cancel').length, 0);
  assert.deepEqual(watcher.lines(task.id), []);
  await watcher.startRun(task, RUN);
  await watcher.tick();
  await watcher.stopRun(task, 'r1');
  assert.deepEqual(serve.named('afm_run_cancel'), [{ run_id: 'r1' }]);
});

test('задача закрыта посреди проверки: ведущего не будят', async (t) => {
  const { watcher, serve, task, told } = setup(t);
  await watcher.startRun(task, RUN);
  serve.pending = [failed];
  const tick = watcher.tick();
  watcher.taskEnded(task.id);
  await tick;
  await watcher.tick();
  assert.equal(told.length, 0);
});

test('CI: ждёт все проверки, лог упавшей приходит без ключей', async (t) => {
  const env = setup(t);
  await assert.rejects(env.watcher.watchCi(env.task, { repo: '/p', commit: 'нет' }), /Нет коммита/);
  await env.watcher.watchCi(env.task, { repo: '/p', commit: 'feat' });
  assert.match(await env.watcher.watchCi(env.task, { repo: '/p', commit: 'feat' }), /уже слежу/);
  await env.watcher.tick();
  const lint = { databaseId: 1, name: 'lint', status: 'completed', conclusion: 'success', url: 'u1' };
  const tests = { databaseId: 2, name: 'tests', status: 'in_progress', conclusion: '', url: 'u2' };
  env.gh = [lint];
  await env.watcher.tick();
  env.gh = [lint, tests];
  await env.watcher.tick();
  await env.watcher.tick();
  assert.equal(env.told.length, 0);
  assert.deepEqual(env.watcher.lines(env.task.id), ['CI abcdef12: готово 1 из 2']);
  env.gh = [lint, { ...tests, status: 'completed', conclusion: 'failure' }];
  await env.watcher.tick();
  await env.watcher.tick();
  await env.watcher.tick();
  assert.equal(env.told.length, 1);
  assert.match(env.last(), /❌ не прошли 1 из 2[^]*tests: failure\nu2[^]*секрет скрыт[^]*упал тест/);
});

test('CI: успех, не начался вовсе, нет связи', async (t) => {
  const env = setup(t);
  await env.watcher.watchCi(env.task, { repo: '/p', commit: 'feat' });
  env.gh = [{ databaseId: 1, name: 'a', status: 'completed', conclusion: 'skipped' }];
  await env.watcher.tick();
  await env.watcher.tick();
  assert.match(env.last(), /✅ прошли все проверки, 1/);
  await env.watcher.watchCi(env.task, { repo: '/p', commit: 'feat' });
  env.gh = [];
  await env.watcher.tick();
  env.now += 6 * MINUTE;
  await env.watcher.tick();
  assert.match(env.last(), /ни одна проверка не началась/);
  await env.watcher.watchCi(env.task, { repo: '/p', commit: 'feat' });
  env.gh = null;
  await env.watcher.tick();
  env.now += 6 * MINUTE;
  await env.watcher.tick();
  assert.match(env.last(), /нет связи[^]*нет сети/);
});

test('отчёт приходит по таймеру, пропущенные сливаются в один', async (t) => {
  const { store, task } = setup(t);
  const sent = [];
  let now = 0;
  const reports = new Reports({ store, telegram: { send: async (text) => sent.push(text) }, describe: ({ title }) => title, now: () => now });
  assert.throws(() => reports.set(task, -1), /целое/);
  reports.set(task, 10);
  await reports.tick();
  assert.equal(sent.length, 0);
  now = 65 * MINUTE;
  await reports.tick();
  await reports.tick();
  assert.deepEqual(sent, ['📊 релиз']);
  now += 10 * MINUTE;
  await reports.tick();
  assert.equal(sent.length, 2);
  reports.set(task, 0);
  now += 10 * MINUTE;
  await reports.tick();
  reports.set(task, 10);
  store.setStatus(task.id, 'done');
  now += 20 * MINUTE;
  await reports.tick();
  assert.equal(sent.length, 2);
});
