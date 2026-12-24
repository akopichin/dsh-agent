import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ChatBridge, EMPTY_CHAT } from './src/chat-bridge.js';
import { readJson, writeJson } from './src/json-file.js';
import { Telegram } from './src/telegram.js';

export const name = 'dsh-agent';
export const inject = ['sessionController'];

const readSecret = (file) => fs.readFileSync(file, 'utf8').trim();

export function apply(ctx, config = {}) {
  const secrets = path.join(os.homedir(), '.afm/secrets');
  const {
    root = path.join(os.homedir(), '.dsh-agent'),
    cwd = path.join(os.homedir(), 'work'),
    tokenFile = path.join(secrets, 'dsh-agent-bot'),
    chatIdFile = path.join(secrets, 'dsh-agent-chatid'),
    apiBase,
  } = config;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const stateFile = path.join(root, 'chat.json');
  const log = (text) => fs.appendFileSync(path.join(root, 'plugin.log'), `${new Date().toISOString()} ${text}\n`);

  const bridge = new ChatBridge({
    sessions: ctx.sessionController,
    telegram: new Telegram({ token: readSecret(tokenFile), chatId: readSecret(chatIdFile), apiBase }),
    state: readJson(stateFile, EMPTY_CHAT),
    save: (state) => writeJson(stateFile, state),
    cwd,
    log,
  });
  const stop = new AbortController();
  ctx.effect(() => () => stop.abort());
  // Впереди Desktop: он забирает запрос себе и дальше не передаёт.
  ctx.on('approval/request', (request, next) => bridge.approve(request, next), { prepend: true });
  ctx.on('user-questions/request', (request, next) => bridge.answer(request, next), { prepend: true });
  bridge.run(stop.signal).catch((error) => log(`чат остановился: ${error.message}`));
}
