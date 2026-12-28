import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ClaudeTalk } from '../src/claude-talk.js';
import { Store } from '../src/store.js';

function setup(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const env = { store, asked: [], heard: [], reports: [], written: [], answer: 'Передать', stop: new AbortController() };
  env.first = store.createTask({ title: 'релиз', cwd: '/p', worker: 'codex' }, 'дело');
  env.second = store.createTask({ title: 'доки', cwd: '/p', worker: 'codex' }, 'дело');
  env.tasks = {
    paused: false,
    byNumber(number) {
      const task = store.taskByNumber(Number(number));
      if (task?.status !== 'active') throw new Error(`Агент №${number} сейчас не работает`);
      return task;
    },
    async hearClaude(task, text) { env.heard.push([task?.number ?? null, text]); },
  };
  const talk = new ClaudeTalk({
    tasks: env.tasks,
    store,
    confirm: async (...args) => { env.asked.push(args); if (env.answer instanceof Error) throw env.answer; return env.answer; },
    report: (text) => env.reports.push(text),
    journal: { add: (message) => env.written.push(message) },
    signal: env.stop.signal,
  });
  env.pass = (to, text) => talk.pass({ to, text });
  return env;
}

test('каждое сообщение Claude ждёт кнопки, отказ возвращается ему', async (t) => {
  const env = setup(t);
  await env.pass('1', 'проверь тесты');
  await env.pass('1', 'и линт');
  assert.equal(env.asked.length, 2);
  assert.match(env.asked[0][0], /передать №1 Codex «релиз»\?\n\nпроверь тесты/);
  assert.deepEqual(env.asked[0][1], ['Передать', 'До конца задачи без вопросов', 'Отклонить']);
  assert.deepEqual(env.heard, [[1, 'проверь тесты'], [1, 'и линт']]);
  assert.deepEqual(env.written[0], { from: 'Claude', to: '№1 Codex «релиз»', text: 'проверь тесты' });
  env.answer = 'Отклонить';
  await env.pass('1', 'запушь');
  assert.equal(env.heard.length, 2);
  assert.match(env.reports[0], /для 1 не передано\]\n\nВладелец отклонил/);
});

test('разрешение без вопросов действует только на одного адресата', async (t) => {
  const env = setup(t);
  env.answer = 'Всегда без вопросов';
  await env.pass('main', 'привет');
  await env.pass('main', 'ещё');
  assert.equal(env.asked.length, 1);
  env.answer = 'До конца задачи без вопросов';
  await env.pass('1', 'раз');
  await env.pass('1', 'два');
  assert.equal(env.asked.length, 2);
  env.answer = 'Передать';
  await env.pass('2', 'три');
  assert.equal(env.asked.length, 3);
  assert.deepEqual(env.heard, [[null, 'привет'], [null, 'ещё'], [1, 'раз'], [1, 'два'], [2, 'три']]);
});

test('пауза, пустой текст, лишний номер не доходят до владельца, остановка DSH оставляет письмо', async (t) => {
  const env = setup(t);
  await env.pass('9', 'эй');
  await env.pass('чужой', 'эй');
  await env.pass('1', '');
  await env.pass('1', 'я'.repeat(10_001));
  env.tasks.paused = true;
  await env.pass('1', 'эй');
  assert.equal(env.asked.length, 0);
  assert.equal(env.reports.length, 5);
  env.tasks.paused = false;
  env.answer = new Error('остановлен');
  env.stop.abort();
  await assert.rejects(env.pass('1', 'эй'), /остановлен/);
  assert.equal(env.reports.length, 5);
});
