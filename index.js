import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ChatBridge, EMPTY_CHAT } from './src/chat-bridge.js';
import { ClodikChannel } from './src/clodik-channel.js';
import { fixImageLimit } from './src/image-limit.js';
import { desktopApi } from './src/desktop-api.js';
import { Host } from './src/host.js';
import { readJson, writeJson } from './src/json-file.js';
import { transcribe } from './src/speech.js';
import { Store } from './src/store.js';
import { Tasks } from './src/tasks.js';
import { Telegram } from './src/telegram.js';
import { describe } from './src/tools.js';

export const name = 'dsh-agent';
export const inject = ['sessionController', 'workspaceRegistry', 'attachments', 'webServer'];

const HELLO = '👋 Помощник подключён. Поздоровайся с владельцем одной строкой.';

const readSecret = (file) => fs.readFileSync(file, 'utf8').trim();

/** Ошибка здесь не дала бы открыться всему DSH, поэтому плагин пишет её в журнал и остаётся выключенным. */
export function apply(ctx, { root = path.join(os.homedir(), '.dsh-agent'), ...config } = {}) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const log = (text) => fs.appendFileSync(path.join(root, 'plugin.log'), `${new Date().toISOString()} ${text}\n`);
  try {
    start(ctx, root, config, log);
  } catch (error) {
    log(`плагин не запустился: ${error.message}`);
  }
}

function start(ctx, root, config, log) {
  const secrets = path.join(os.homedir(), '.afm/secrets');
  const {
    cwd = path.join(os.homedir(), 'work'),
    tokenFile = path.join(secrets, 'dsh-agent-bot'),
    chatIdFile = path.join(secrets, 'dsh-agent-chatid'),
    apiBase,
    clodik,
  } = config;
  const stop = new AbortController();
  const stateFile = path.join(root, 'chat.json');

  const telegram = new Telegram({ token: readSecret(tokenFile), chatId: readSecret(chatIdFile), apiBase });
  // Desktop показывает в списке только непустые разговоры, привязанные к проекту.
  const show = async (sessionId, folder) => {
    const workspace = await ctx.workspaceRegistry.create(folder);
    if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId);
  };
  const showMain = async (sessionId, folder) => {
    await show(sessionId, folder);
    // Повтор с тем же requestId DSH отбрасывает: приветствие приходит один раз.
    await ctx.sessionController.prompt({
      sessionId, requestId: `event-hello-${sessionId}`, mode: 'queue', content: [{ type: 'text', text: HELLO }],
    }, stop.signal);
  };
  const store = new Store(path.join(root, 'state.db'));
  const host = new Host({
    store,
    telegram,
    base: cwd,
    notifyLeader: (task, text) => tasks.notifyLeader(task, text),
    taskFolder: ({ id }) => path.join(root, 'tasks', id),
    log,
  });
  const tasks = new Tasks({
    store,
    sessions: ctx.sessionController,
    mainSession: () => bridge.sessionId,
    root,
    show,
    host,
    openChannel: ({ id, cwd: folder }) => new ClodikChannel({ id, cwd: folder, root: path.join(root, 'workers'), command: clodik }),
    log,
  });
  const commands = {
    '/tasks': () => describe(tasks.list()),
    '/agreements': () => host.agreements(),
    '/stop': () => { tasks.paused = true; return 'Новых поручений не будет, начатое clodik доделает. Продолжить: /start_work'; },
    '/start_work': () => { tasks.paused = false; return 'Поручения снова разрешены.'; },
  };
  const bridge = new ChatBridge({
    sessions: ctx.sessionController,
    telegram,
    state: readJson(stateFile, EMPTY_CHAT),
    save: (state) => writeJson(stateFile, state),
    cwd,
    commands,
    tasks,
    show: showMain,
    decide: (id, key) => host.decide(id, key),
    transcribe: (audio, signal) => transcribe(audio, { model: path.join(root, 'whisper.bin'), signal }),
    log,
  });
  ctx.effect(() => async () => {
    stop.abort();
    await Promise.all([tasks.close(), host.close()]);
    store.close();
  });
  ctx.effect(() => fixImageLimit(ctx.attachments));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/dsh-agent/api', handler: desktopApi(host) }));
  ctx.provide('dshAgentTasks', tasks);
  ctx.provide('dshAgentHost', host);
  // Впереди Desktop: он забирает запрос себе и дальше не передаёт.
  ctx.on('approval/request', (request, next) => bridge.approve(request, next), { prepend: true });
  ctx.on('user-questions/request', (request, next) => bridge.answer(request, next), { prepend: true });
  host.start();
  tasks.start();
  bridge.run(stop.signal).catch((error) => log(`чат остановился: ${error.message}`));
}
