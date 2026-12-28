import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatNotes } from '../src/chat-notes.js';

const message = (text) => ({ from: 'Ты', to: 'Claude', text });

test('записи ждут, пока разговор не открыт, и идут по порядку', async () => {
  const written = [];
  let session;
  const notes = new ChatNotes({ session: () => session, load: async () => ({ appendPluginRecord: (...args) => written.push(args) }) });
  await notes.add(message('первое'));
  assert.deepEqual(written, []);
  session = 'разговор';
  await notes.add(message('второе'));
  await notes.flush();
  assert.deepEqual(written, ['первое', 'второе'].map((text) => ['разговор', 'plugin:dsh-agent/message', message(text)]));
});

test('сбой записи не мешает переписке и не копит сообщения', async () => {
  const log = [];
  const written = [];
  let broken = true;
  const load = async () => {
    if (broken) throw new Error('нет модуля');
    return { appendPluginRecord: (...args) => written.push(args) };
  };
  const notes = new ChatNotes({ session: () => 'разговор', load, log: (text) => log.push(text) });
  await notes.add(message('потеряно'));
  broken = false;
  await notes.add(message('видно'));
  assert.deepEqual(log, ['сообщение не показано в разговоре помощника: нет модуля']);
  assert.deepEqual(written.map(([, , { text }]) => text), ['видно']);
});
