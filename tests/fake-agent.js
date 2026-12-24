#!/usr/bin/env node
// Поддельный ACP-агент. Помнит реплики сессии в папке FAKE_STORE и ведёт себя по первому слову реплики.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const store = process.env.FAKE_STORE;
const waiting = new Map();
let nextId = 1000;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const file = (sessionId) => path.join(store, `${sessionId}.json`);
// Как у настоящего Claude, сессия попадает на диск только с первой репликой.
const unsaved = new Map();
const load = (sessionId) => unsaved.get(sessionId) ?? JSON.parse(fs.readFileSync(file(sessionId), 'utf8'));
const save = (sessionId, session) => fs.writeFileSync(file(sessionId), JSON.stringify(session));
const say = (sessionId, text) => send({
  method: 'session/update',
  params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const ask = (method, params) => new Promise((resolve) => {
  nextId += 1;
  waiting.set(nextId, resolve);
  send({ id: nextId, method, params });
});

fs.appendFileSync(path.join(store, 'starts'), `${process.pid}\n`);
if (fs.existsSync(path.join(store, 'broken'))) process.exit(1);

let steered = null;
let cancelled = null;
let claudeDied = false;

const flag = (name) => fs.existsSync(path.join(store, name));
process.on('SIGTERM', () => {
  cancelled?.();
  setTimeout(() => process.exit(0), 20);
});

async function prompt(id, { sessionId, prompt: blocks }) {
  if (claudeDied) return send({ id, error: { code: -32002, message: 'Resource not found' } });
  if (flag('die-on-prompt')) {
    fs.rmSync(path.join(store, 'die-on-prompt'));
    process.kill(process.pid, 'SIGKILL');
  }
  const text = blocks[0].text;
  const session = load(sessionId);
  session.prompts.push(text);
  unsaved.delete(sessionId);
  save(sessionId, session);
  const done = (stopReason = 'end_turn') => send({ id, result: { stopReason } });

  if (flag('cancel-unsaved')) {
    fs.rmSync(file(sessionId));
    return done('cancelled');
  }
  if (text.startsWith('умри')) process.kill(process.pid, 'SIGKILL');
  if (text.startsWith('ошибка')) return send({ id, error: { code: -32000, message: 'Authentication required' } });
  if (text.startsWith('claude умер')) {
    claudeDied = true;
    return send({ id, error: { code: -32603, message: 'The Claude Agent process exited unexpectedly' } });
  }
  if (text.startsWith('права')) {
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: {},
      options: [{ optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }],
    });
    say(sessionId, answer.outcome.optionId);
    return done();
  }
  if (text.startsWith('сеть')) {
    const failure = (severity, title, actions) => ({ jetbrains: { air: { version: 1, sessionFailure: { severity, title, actions } } } });
    send({ method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'session_info_update', _meta: failure('warning', 'Reconnecting, attempt 1 of 10.', []) } } });
    return send({ id, result: { stopReason: 'end_turn', _meta: failure('error', 'API Error: нет сети', ['retry']) } });
  }
  if (text.startsWith('лимит')) {
    return send({ id,
      result: { stopReason: 'end_turn',
        _meta: { jetbrains: { air: { version: 1, sessionFailure: { severity: 'error', title: 'лимит исчерпан', actions: [] } } } } } });
  }
  if (text.startsWith('итог без сети')) {
    done();
    const _meta = { jetbrains: { air: { version: 1, sessionFailure: { severity: 'warning', title: 'нет сети', actions: [] } } } };
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'session_info_update', _meta } } });
    // Сдавшись, настоящий адаптер присылает только конец фонового ответа, без ошибки.
    return send({ method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'usage_update', _meta: { '_claude/origin': { kind: 'task-notification' } } } } });
  }
  if (text.startsWith('начало фона')) {
    done();
    return say(sessionId, 'фон ');
  }
  if (text.startsWith('конец фона')) {
    say(sessionId, 'закончен');
    send({ method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'usage_update', _meta: { '_claude/origin': { kind: 'task-notification' } } } } });
    say(sessionId, 'ответ');
    send({ method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'usage_update', _meta: { '_claude/origin': { kind: 'human' } } } } });
    return done();
  }
  if (text.startsWith('фон')) {
    done();
    say(sessionId, 'фон ');
    say(sessionId, 'закончен');
    return send({ method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'usage_update', _meta: { '_claude/origin': { kind: 'task-notification' } } } } });
  }
  if (text.startsWith('инструмент')) {
    say(sessionId, 'смотрю');
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', title: 'ls' } } });
    say(sessionId, 'готово');
    return done();
  }
  if (text.startsWith('жди')) {
    const outcome = await new Promise((resolve) => {
      steered = (extra) => resolve({ text: extra, stopReason: 'end_turn' });
      cancelled = () => resolve({ text: '', stopReason: 'cancelled' });
    });
    if (outcome.text === 'упади') process.kill(process.pid, 'SIGKILL');
    if (outcome.text) say(sessionId, `учёл: ${outcome.text}`);
    return done(outcome.stopReason);
  }
  if (text.startsWith('кириллица')) {
    const line = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'привет\u2028мир' } } } })}\n`);
    const middle = line.indexOf(Buffer.from('в')) + 1;
    process.stdout.write(line.subarray(0, middle));
    setTimeout(() => { process.stdout.write(line.subarray(middle)); done(); }, 30);
    return undefined;
  }
  say(sessionId, `реплик: ${session.prompts.length}, `);
  say(sessionId, `режим: ${session.mode}`);
  return done();
}

function handle({ id, method, params, result }) {
  if (method === undefined) { waiting.get(id)?.(result); return; }
  if (method === 'session/new' && fs.existsSync(path.join(store, 'refuse'))) send({ id, error: { code: -32000, message: 'отказ' } });
  else if (method === 'initialize' && flag('slow')) setTimeout(() => send({ id, result: { protocolVersion: 1 } }), 300);
  else if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (method === 'session/new') {
    const sessionId = `s${process.pid}`;
    unsaved.set(sessionId, { prompts: [], mode: 'auto', resumed: 0 });
    send({ id, result: { sessionId } });
  } else if (method === 'session/resume' && !fs.existsSync(file(params.sessionId))) {
    send({ id, error: { code: -32002, message: 'Resource not found' } });
  } else if (method === 'session/resume') {
    const session = load(params.sessionId);
    save(params.sessionId, { ...session, resumed: session.resumed + 1 });
    send({ id, result: {} });
  } else if (method === 'session/set_mode') {
    const session = { ...load(params.sessionId), mode: params.modeId };
    if (unsaved.has(params.sessionId)) unsaved.set(params.sessionId, session);
    else save(params.sessionId, session);
    send({ id, result: {} });
  } else if (method === '_session/steering') {
    if (steered) steered(params.prompt[0].text);
    send({ id, result: { outcome: steered ? 'injected' : 'promptRequired' } });
  } else if (method === 'session/cancel') cancelled?.();
  else if (method === 'session/prompt') prompt(id, params);
  else send({ id, error: { code: -32601, message: 'Method not found' } });
}

readline.createInterface({ input: process.stdin })
  .on('line', (line) => handle(JSON.parse(line)))
  .on('close', () => process.exit(0));
