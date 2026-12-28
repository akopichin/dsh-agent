import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { desktopApi } from '../src/desktop-api.js';

test('решение принимается только от владельца DSH и только с заголовком', async (t) => {
  const decided = [];
  const host = { pending: () => [{ id: 'a', text: 'push?', options: [] }], decide: (...args) => decided.push(args) };
  const answered = [];
  const questions = { pending: () => [{ id: 'q', text: 'Разрешить bash?', options: [], custom: false }], decide: (answer) => answered.push(answer) };
  let peer = { principal: { kind: 'owner' } };
  const sent = [];
  const mailbox = { listening: true, send: (text) => sent.push(text) };
  const journal = { lastToOwner: 'm1', messages: [{ id: 'm1', text: 'готово' }] };
  const handler = desktopApi({ host, questions, mailbox, journal });
  const server = http.createServer((request, response) => handler(request, response, peer));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (body, headers = { 'x-dsh-agent': '1' }) => fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers, body });

  const answer = await send('{"decide":{"id":"a","key":"once"}}');
  assert.deepEqual(await answer.json(), { pending: [...questions.pending(), ...host.pending()], claude: { last: 'm1', listening: true, messages: [] } });
  assert.deepEqual((await (await send('{"claude":{"text":"как дела?"}}')).json()).claude.messages, journal.messages);
  assert.deepEqual(sent, ['как дела?']);
  assert.deepEqual(decided, [['a', 'once']]);
  assert.deepEqual(answered, [{ id: 'a', key: 'once' }]);
  assert.equal((await send('{"decide":{"id":"a","key":"once"}}', {})).status, 403);
  peer = { principal: { kind: 'guest' } };
  assert.equal((await send('{}')).status, 403);
  peer = undefined;
  assert.equal((await send('{}')).status, 403);
  peer = { principal: { kind: 'owner' } };
  assert.equal((await send('не json')).status, 400);
  assert.equal((await send(`{"a":"${'x'.repeat(20_000)}"}`)).status, 400);
  assert.equal(decided.length, 1);
});
