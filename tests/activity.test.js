import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Activity } from '../src/activity.js';

const call = (seq, name, args) => ({ type: 'tool/call', seq, time: seq, data: { callId: `c${seq}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const result = (seq, id, text, isError = false) => ({ type: 'tool/result', seq, time: seq, data: { message: { toolCallId: id, content: [{ type: 'text', text }], isError } } });

test('действия агента собираются из событий разговора', () => {
  const activity = new Activity();
  const events = [
    { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
    call(2, 'bash', { command: 'git status' }),
    result(3, 'c2', 'чисто'),
    call(4, 'progress', { text: 'смотрю' }),
    call(5, 'apply_patch', { input: '*** Begin Patch\n*** Update File: a.js\n+1\n*** Add File: b.js\n+2\n*** End Patch' }),
    result(6, 'c5', 'не подошло', true),
    { type: 'assistant/message', seq: 7, time: 7, data: { message: { content: [{ type: 'text', text: 'Нашёл причину' }] } } },
    { type: 'assistant/message', seq: 8, time: 8, data: { message: { content: [{ type: 'tool-call' }] } } },
    call(9, 'bash', 'не json'),
    call(10, 'mcp__gh__get_issue', {}),
  ];
  for (const event of events) activity.record('т', event);
  // Повтор после переподключения ничего не меняет.
  for (const event of events) activity.record('т', event);
  const { running, actions } = activity.of('т');
  assert.equal(running, true);
  assert.deepEqual(actions.map(({ title, output, state }) => [title, output, state]), [
    ['$ git status', 'чисто', 'done'],
    ['Меняет a.js, b.js', 'не подошло', 'failed'],
    ['💬 Нашёл причину', '', 'done'],
    ['bash', '', 'running'],
    ['mcp__gh__get_issue', '', 'running'],
  ]);
  activity.record('т', { type: 'turn/end', seq: 11, time: 11, data: { reason: { kind: 'completed' } } });
  assert.equal(activity.of('т').running, false);
});

test('хранятся только последние действия, длинный вывод обрезается', () => {
  const activity = new Activity();
  for (let seq = 1; seq <= 30; seq += 1) activity.record('т', call(seq, 'read', { file_path: `${seq}.md` }));
  activity.record('т', result(31, 'c30', 'я'.repeat(5000)));
  const { actions } = activity.of('т');
  assert.equal(actions.length, 20);
  assert.equal(actions[0].title, 'Читает 11.md');
  assert.equal(actions.at(-1).output.length, 801);
  activity.forget('т');
  assert.deepEqual(activity.of('т').actions, []);
});
