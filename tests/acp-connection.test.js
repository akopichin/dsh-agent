import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AcpConnection, AcpError, ConnectionLost } from '../src/acp-connection.js';

const agent = fileURLToPath(new URL('fake-agent.js', import.meta.url));

function connect(t, command = [process.execPath, agent]) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-'));
  const connection = new AcpConnection({ command, cwd: store, env: { ...process.env, FAKE_STORE: store }, stderr: 'ignore' });
  t.after(async () => {
    await connection.close();
    fs.rmSync(store, { recursive: true, force: true });
  });
  return connection;
}

async function session(connection) {
  await connection.request('initialize', { protocolVersion: 1 });
  return (await connection.request('session/new', {})).sessionId;
}

const say = (connection, sessionId, text) => connection.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });

test('ответ агента приходит на свой запрос', async (t) => {
  const connection = connect(t);
  assert.equal((await connection.request('initialize', {})).protocolVersion, 1);
});

test('ошибка агента сохраняет код и текст', async (t) => {
  const connection = connect(t);
  const id = await session(connection);
  await assert.rejects(say(connection, id, 'ошибка'), (error) => error instanceof AcpError
    && error.code === -32000 && /Authentication required/.test(error.message));
});

test('смерть процесса отклоняет ожидающий запрос', async (t) => {
  const connection = connect(t);
  const id = await session(connection);
  await assert.rejects(say(connection, id, 'умри'), ConnectionLost);
  await assert.rejects(connection.request('initialize', {}), ConnectionLost);
});

test('запрос от агента получает ответ', async (t) => {
  const connection = connect(t);
  connection.onRequest = (method, params) => {
    assert.equal(method, 'session/request_permission');
    return { outcome: { outcome: 'selected', optionId: params.options[1].optionId } };
  };
  const texts = [];
  connection.on('notification', (method, params) => texts.push(params.update.content.text));
  await say(connection, await session(connection), 'права');
  assert.deepEqual(texts, ['yes']);
});

test('символ, разрезанный между кусками вывода, приходит целым', async (t) => {
  const connection = connect(t);
  const texts = [];
  connection.on('notification', (method, params) => texts.push(params.update.content.text));
  await say(connection, await session(connection), 'кириллица');
  assert.deepEqual(texts, ['привет\u2028мир']);
});

test('несуществующая команда выглядит как обрыв', async (t) => {
  const connection = connect(t, ['/no/such/agent']);
  await assert.rejects(connection.request('initialize', {}), ConnectionLost);
});
