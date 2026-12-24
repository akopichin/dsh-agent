import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Brain, EMPTY_BRAIN } from '../src/brain.js';

const settle = (ms = 15) => new Promise((resolve) => { setTimeout(resolve, ms); });
const GPT = { provider: 'codex', model: 'gpt', reasoningEffort: 'high' };

function setup(t) {
  const catalog = { codex: ['gpt', 'mini'], deepseek: ['chat', 'mini'], сломан: null };
  const env = { models: { главный: GPT, ведущий: GPT }, broken: [], retried: [], told: [], state: EMPTY_BRAIN };
  env.brain = new Brain({
    llm: {
      listProviders: () => Object.keys(catalog).map((id) => ({ id })),
      listModels: async (provider) => catalog[provider].map((id) => ({ provider, id })),
    },
    current: async (sessionId) => env.models[sessionId],
    select: async (sessionId, model) => {
      if (env.broken.includes(sessionId)) throw new Error('разговор удалён');
      env.models[sessionId] = model;
    },
    sessions: () => ['главный', 'ведущий'],
    retry: (sessionId) => env.retried.push(sessionId),
    tell: (text) => env.told.push(text),
    state: env.state,
    save: (saved) => { env.state = saved; },
    retryDelayMs: 5,
  });
  t.after(() => env.brain.close());
  env.start = (sessionId) => env.brain.onEvent(sessionId, { type: 'turn/start', data: {} });
  env.end = (sessionId, reason = { kind: 'completed' }) => env.brain.onEvent(sessionId, { type: 'turn/end', data: { reason } });
  env.fail = async (sessionId, message = 'лимит') => {
    await env.start(sessionId);
    await env.end(sessionId, { kind: 'error', error: { message } });
  };
  return env;
}

test('модель меняется у главного и ведущих, неоднозначное имя не угадывается', async (t) => {
  const env = setup(t);
  assert.match(await env.brain.describe(), /Сейчас: codex\/gpt\nЗапасная: не назначена[^]*codex\/mini\ndeepseek\/chat/);
  assert.equal(await env.brain.use('chat'), 'Думаю теперь на deepseek/chat.');
  const chat = { provider: 'deepseek', model: 'chat' };
  assert.deepEqual(env.models, { главный: chat, ведущий: chat });
  await assert.rejects(env.brain.use('mini'), /несколько/);
  await assert.rejects(env.brain.use('нет'), /Нет модели/);
  await env.brain.use('codex/gpt');
  assert.deepEqual(env.models.главный, GPT);
});

test('два отказа повторяются, после третьего включается запасная и ответ пробуется снова', async (t) => {
  const env = setup(t);
  await env.brain.setBackup('deepseek/chat');
  for (const count of [1, 2]) {
    await env.fail('ведущий');
    await settle();
    assert.equal(env.retried.length, count);
  }
  assert.equal(env.told.length, 0);
  await env.fail('ведущий');
  assert.equal(env.models.главный.model, 'chat');
  assert.deepEqual(env.retried, ['ведущий', 'ведущий', 'ведущий']);
  assert.match(env.told[0], /codex\/gpt не отвечает \(лимит\)[^]*deepseek\/chat[^]*Вернуть: \/brain codex\/gpt$/);
});

test('битый разговор не мешает переключить остальные, владелец о нём узнаёт', async (t) => {
  const env = setup(t);
  env.broken = ['главный'];
  await env.brain.setBackup('chat');
  for (let i = 0; i < 3; i += 1) await env.fail('ведущий');
  assert.equal(env.models.ведущий.model, 'chat');
  assert.deepEqual(env.retried, ['ведущий']);
  assert.match(env.told[0], /Не переключились разговоры: 1\. разговор удалён/);
});

test('повтор отменяется, если сессия уже отвечает, и не задваивается при смене модели', async (t) => {
  const env = setup(t);
  await env.fail('главный');
  await env.start('главный');
  await settle();
  assert.deepEqual(env.retried, []);
  await env.end('главный', { kind: 'aborted' });
  await env.fail('главный');
  await env.brain.use('chat');
  await settle();
  assert.deepEqual(env.retried, ['главный']);
});

test('без запасной или на ней самой плагин сообщает один раз и ждёт выбора', async (t) => {
  const env = setup(t);
  await env.fail('главный', 'сеть');
  await env.start('главный');
  await env.end('главный');
  for (let i = 0; i < 5; i += 1) await env.fail('главный', 'сеть');
  await settle();
  assert.equal(env.told.length, 1);
  assert.match(env.told[0], /codex\/gpt не отвечает 3 раза подряд: сеть[^]*\/brain/);
  const before = env.retried.length;
  await env.brain.use('chat');
  assert.equal(env.retried.length, before + 1);
  await env.brain.setBackup('chat');
  for (let i = 0; i < 3; i += 1) await env.fail('главный', 'сеть');
  assert.match(env.told[1], /deepseek\/chat не отвечает 3 раза/);
});

test('запасная недоступна: одно сообщение и никаких новых запросов', async (t) => {
  const env = setup(t);
  await env.brain.setBackup('chat');
  env.broken = ['главный', 'ведущий'];
  for (let i = 0; i < 5; i += 1) await env.fail('главный');
  await settle();
  assert.deepEqual(env.retried, []);
  assert.equal(env.told.length, 1);
  assert.match(env.told[0], /перейти на запасную не получилось: разговор удалён/);
  await assert.rejects(env.brain.use('chat'), /разговор удалён/);
  env.broken = [];
  await env.brain.use('chat');
  assert.deepEqual(env.retried, ['главный']);
});

test('две сессии отказали одновременно: модель меняется один раз', async (t) => {
  const env = setup(t);
  await env.brain.setBackup('chat');
  for (let i = 0; i < 3; i += 1) await Promise.all([env.fail('главный'), env.fail('ведущий')]);
  assert.equal(env.told.length, 1);
  assert.deepEqual(env.retried, ['главный', 'ведущий']);
});
