import assert from 'node:assert/strict';
import { test } from 'node:test';

import { askModel, codexModel } from '../src/ask-model.js';

const answer = (chunks) => ({ async* stream(options) { this.options = options; yield* chunks; } });

test('собирает текст ответа без рассуждений, оборванный ответ не принимает', async () => {
  const llm = answer([{ type: 'reasoning-delta', text: 'думаю' }, { type: 'text-delta', text: 'да' }, { type: 'text-delta', text: '!' }, { type: 'finish', reason: { kind: 'stop' } }]);
  assert.equal(await askModel(llm, { provider: 'p', model: 'm' }, { system: 'правила', text: 'вопрос' }), 'да!');
  assert.equal(llm.options.model, 'm');
  await assert.rejects(askModel(answer([{ type: 'finish', reason: { kind: 'error', failure: { message: 'нет денег' } } }]), {}, {}), /нет денег/);
  await assert.rejects(askModel(answer([{ type: 'text-delta', text: 'да' }]), {}, {}), /оборвался/);
});

test('разбор берёт модель Codex: выбранную владельцем, иначе первую в каталоге', async () => {
  const llm = { listModels: async () => [{ id: 'gpt-a' }, { id: 'gpt-b' }] };
  const other = { provider: 'deepseek', model: 'chat' };
  const mine = { provider: 'openai-codex', model: 'gpt-b', reasoningEffort: 'high' };
  assert.equal(await codexModel(llm, [other, mine]), mine);
  assert.deepEqual(await codexModel(llm, [other, undefined]), { provider: 'openai-codex', model: 'gpt-a' });
  await assert.rejects(codexModel({ listModels: async () => { throw new Error('нет поставщика'); } }, [other]), /не подключён Codex/);
});
