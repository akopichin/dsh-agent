import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { terminalTalk } from '../src/terminal-talk.js';

const HUMAN = { kind: 'human' };
const time = (hour) => `2026-12-30T${hour}:00:00.000Z`;
const user = (uuid, hour, content, extra = {}) => ({ type: 'user', uuid, timestamp: time(hour), cwd: '/w/afm', entrypoint: 'cli', origin: HUMAN, message: { content }, ...extra });
const claude = (uuid, hour, text, extra = {}) => ({ type: 'assistant', uuid, timestamp: time(hour), cwd: '/w/afm', entrypoint: 'cli', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] }, ...extra });

test('берёт слова владельца и ответы, остальное пропускает', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const write = (project, records) => {
    fs.mkdirSync(path.join(folder, project));
    fs.writeFileSync(path.join(folder, project, 'a.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n{"origin":{"kind":"human"`);
  };
  write('afm', [
    user('1', '09', 'вчерашнее'),
    user('2', '11', 'глянь лог <pasted_content id="7f">секретный лог</pasted_content id="7f">'),
    claude('3', '12', 'промежуточное', { message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'промежуточное' }] } }),
    claude('4', '13', 'готово'),
    { type: 'attachment', uuid: '5', timestamp: time('14'), cwd: '/w/afm', entrypoint: 'cli', attachment: { type: 'queued_command', origin: HUMAN, prompt: 'ещё одно', source_uuid: '6' } },
    user('6', '14', 'ещё одно'),
    user('7', '15', 'уведомление', { origin: { kind: 'task-notification' } }),
    user('8', '15', '<command-name>/clear</command-name>'),
    user('9', '15', 'задание от afm', { entrypoint: 'sdk-cli' }),
    claude('10', '15', 'ответ подагента', { isSidechain: true }),
    user('11', '20', 'завтрашнее'),
  ]);
  write('копия', [claude('4', '13', 'готово')]);
  const messages = await terminalTalk(folder, Date.parse(time('10')), Date.parse(time('19')));
  assert.deepEqual(messages.map(({ from, to, text }) => [from, to, text]), [
    ['Ты', 'Claude в терминале, папка /w/afm', 'глянь лог [вставленный текст]'],
    ['Claude в терминале, папка /w/afm', 'Ты', 'готово'],
    ['Ты', 'Claude в терминале, папка /w/afm', 'ещё одно'],
  ]);
  assert.deepEqual(await terminalTalk(path.join(folder, 'нет'), 0, 1), []);
});
