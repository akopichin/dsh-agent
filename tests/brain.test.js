import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Brain, EMPTY_BRAIN } from '../src/brain.js';

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });

function setup(t, state = EMPTY_BRAIN) {
  const env = { current: { provider: 'codex', model: 'gpt' }, selected: [], retried: [], told: [], state };
  const catalog = { codex: ['gpt', 'mini'], deepseek: ['chat', 'mini'], сломан: null };
  env.brain = new Brain({
    llm: {
      listProviders: () => Object.keys(catalog).map((id) => ({ id })),
      listModels: async (provider) => catalog[provider].map((id) => ({ provider, id })),
    },
    current: () => env.current,
    select: async (sessionId, model) => { env.selected.push(sessionId); env.current = model; },
    sessions: () => ['главный', 'ведущий'],
    retry: (sessionId) => env.retried.push(sessionId),
    tell: (text) => env.told.push(text),
    state,
    save: (saved) => { env.state = saved; },
    retryDelayMs: 1,
  });
  t.after(() => env.brain.close());
  return env;
}

test('модель меняется у главного и ведущих, неоднозначное имя не угадывается', async (t) => {
  const env = setup(t);
  assert.match(await env.brain.describe(), /Сейчас: codex\/gpt\nЗапасная: не назначена[^]*codex\/mini\ndeepseek\/chat/);
  assert.match(await env.brain.use('chat'), /deepseek\/chat/);
  assert.deepEqual(env.selected, ['главный', 'ведущий']);
  assert.deepEqual(env.current, { provider: 'deepseek', model: 'chat' });
  await assert.rejects(env.brain.use('mini'), /несколько/);
  await assert.rejects(env.brain.use('нет'), /Нет модели/);
  await env.brain.use('codex/mini');
  assert.equal(env.current.provider, 'codex');
});

test('два отказа повторяются, после третьего включается запасная и ответ пробуется снова', async (t) => {
  const env = setup(t);
  await env.brain.setBackup('deepseek/chat');
  assert.deepEqual(env.state, { backup: { provider: 'deepseek', model: 'chat' } });
  for (const count of [1, 2]) {
    await env.brain.failed('ведущий', 'лимит');
    await settle();
    assert.equal(env.retried.length, count);
  }
  assert.equal(env.told.length, 0);
  await env.brain.failed('ведущий', 'лимит');
  assert.deepEqual(env.current, { provider: 'deepseek', model: 'chat' });
  assert.deepEqual(env.retried, ['ведущий', 'ведущий', 'ведущий']);
  assert.match(env.told[0], /codex\/gpt не отвечает \(лимит\)[^]*deepseek\/chat[^]*Вернуть: \/brain codex\/gpt/);
});

test('без запасной плагин сообщает один раз и ждёт выбора', async (t) => {
  const env = setup(t);
  await env.brain.failed('главный', 'сеть');
  env.brain.worked('главный');
  for (let i = 0; i < 5; i += 1) await env.brain.failed('главный', 'сеть');
  await settle();
  assert.equal(env.told.length, 1);
  assert.match(env.told[0], /3 раза подряд: сеть[^]*\/brain/);
  assert.equal(env.selected.length, 0);
  const before = env.retried.length;
  await env.brain.use('chat');
  assert.equal(env.retried.length, before + 1);
});
