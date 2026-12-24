import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { AfmServe } from '../src/afm-serve.js';

/** Поддельный afm serve: сессии, ответ JSON или потоком, отказ инструмента. */
async function setup(t) {
  const hostFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'serve-')), 'host.json');
  const env = { hostFile, calls: [], sessions: 0, stream: true, serve: new AfmServe({ hostFile }) };
  const listen = async () => {
    const known = new Set();
    const server = http.createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { id, method, params } = JSON.parse(body);
      const session = request.headers['mcp-session-id'];
      if (method === 'initialize') {
        env.sessions += 1;
        known.add(`s${env.sessions}`);
        response.setHeader('mcp-session-id', `s${env.sessions}`);
      } else if (!known.has(session)) return response.writeHead(404).end('session not found');
      if (id === undefined) return response.writeHead(202).end();
      if (method === 'tools/call') env.calls.push(params);
      const refused = params.name === 'нельзя';
      const result = { isError: refused, content: [], structuredContent: refused ? { code: 'conflict', message: 'занято' } : { ok: params.name } };
      const answer = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (!env.stream) return response.writeHead(200, { 'content-type': 'application/json' }).end(answer);
      const notice = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: {} });
      return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${notice}\n\nevent: message\ndata: ${answer}\n\n`);
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    t.after(() => { server.closeAllConnections(); server.close(); });
    fs.writeFileSync(hostFile, JSON.stringify({ endpoint: `http://127.0.0.1:${server.address().port}/mcp` }));
    env.forget = () => known.clear();
    env.server = server;
  };
  env.listen = listen;
  await listen();
  return env;
}

test('вызывает инструмент в одной сессии, понимает поток и обычный JSON', async (t) => {
  const env = await setup(t);
  assert.deepEqual(await env.serve.tool('список', { a: 1 }), { ok: 'список' });
  env.stream = false;
  assert.deepEqual(await env.serve.tool('ещё'), { ok: 'ещё' });
  assert.equal(env.sessions, 1);
  assert.deepEqual(env.calls, [{ name: 'список', arguments: { a: 1 } }, { name: 'ещё', arguments: {} }]);
});

test('после перезапуска afm serve открывает новую сессию, вызов выполняется один раз', async (t) => {
  const env = await setup(t);
  await env.serve.tool('раз');
  env.forget();
  assert.deepEqual(await env.serve.tool('два'), { ok: 'два' });
  await env.listen();
  assert.deepEqual(await env.serve.tool('три'), { ok: 'три' });
  assert.deepEqual(env.calls.map(({ name }) => name), ['раз', 'два', 'три']);
  assert.equal(env.sessions, 3);
});

test('отказ afm отличается от обрыва связи', async (t) => {
  const env = await setup(t);
  await assert.rejects(env.serve.tool('нельзя'), { code: 'conflict', message: 'занято' });
  env.server.closeAllConnections();
  env.server.close();
  await assert.rejects(env.serve.tool('раз'), /не отвечает/);
  fs.rmSync(env.hostFile);
  await assert.rejects(env.serve.tool('раз'), /Открой панель AFM/);
});
