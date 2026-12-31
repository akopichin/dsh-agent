import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AfmServe } from './src/afm-serve.js';
import { askModel, codexModel } from './src/ask-model.js';
import { Background } from './src/background.js';
import { Brain, EMPTY_BRAIN } from './src/brain.js';
import { ChatBridge, EMPTY_CHAT } from './src/chat-bridge.js';
import { ChatNotes } from './src/chat-notes.js';
import { ClaudeJournal, OWNER } from './src/claude-journal.js';
import { ClaudeTalk } from './src/claude-talk.js';
import { ClodikChannel } from './src/clodik-channel.js';
import { guardCodex } from './src/codex-guard.js';
import { Dream } from './src/dream.js';
import { keepHeartbeat } from './src/heartbeat.js';
import { fixImageLimit } from './src/image-limit.js';
import { keepFile } from './src/inbox.js';
import { desktopApi } from './src/desktop-api.js';
import { Host } from './src/host.js';
import { execute } from './src/host-process.js';
import { readJson, writeJson } from './src/json-file.js';
import { CLAUDE_MARK, Mailbox } from './src/mailbox.js';
import { Memory } from './src/memory.js';
import { ownerFile } from './src/owner-file.js';
import { Reports } from './src/reports.js';
import { Restart } from './src/restart.js';
import { transcribe } from './src/speech.js';
import { Store } from './src/store.js';
import { agentName, Tasks } from './src/tasks.js';
import { MENU } from './src/telegram-menu.js';
import { Telegram } from './src/telegram.js';
import { terminalTalk } from './src/terminal-talk.js';
import { describe, describeAgents, describeTask, listForClaude, stopButtons } from './src/tools.js';
import { Watcher } from './src/watcher.js';

export const name = 'dsh-agent';
export const inject = ['sessions', 'sessionController', 'workspaceRegistry', 'attachments', 'webServer', 'llm', 'agentDefaultModel', 'shell', 'permissionPresets'];

const HELLO = '👋 Помощник подключён. Поздоровайся с владельцем одной строкой.';

const COMMAND_TIMEOUT_MS = 60_000;
// Без сети отправка ждала бы вечно, и вместе с ней агент.
const SEND_TIMEOUT_MS = 15 * 60_000;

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
    apiBase = 'https://api.telegram.org',
    clodik,
    serveFile = path.join(os.homedir(), '.afm/serve/host.json'),
    pollMs,
    claudeSessions = path.join(os.homedir(), '.claude/projects'),
    mail = fileURLToPath(new URL('./mail', import.meta.url)),
  } = config;
  const stop = new AbortController();
  const brainFile = path.join(root, 'brain.json');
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
    await notes.flush();
  };
  const notes = new ChatNotes({ session: () => ctx.sessions.get(bridge.sessionId), log });
  const store = new Store(path.join(root, 'state.db'));
  const memory = new Memory({ folder: path.join(root, 'memory') });
  // Пока сессия ничего не выбирала и не спрашивала, она на модели по умолчанию.
  const modelOf = async (sessionId) => {
    const known = await ctx.sessionController.projections({ sessionId }, stop.signal);
    return known?.values.modelSelection?.next ?? ctx.agentDefaultModel.currentSelection();
  };
  const dream = new Dream({
    store,
    telegram,
    // Помощник бывает и на другой модели, а разбор всегда делает Codex.
    ask: async (system, text, signal) => {
      const model = await codexModel(ctx.llm, [await modelOf(bridge.sessionId), ctx.agentDefaultModel.currentSelection()]);
      return askModel(ctx.llm, model, { system, text, signal });
    },
    remember: (fact) => memory.remember(fact),
    assign: (id, text) => bridge.sayForOwner(`dream-${id}`, text, stop.signal),
    terminal: (after, before) => terminalTalk(claudeSessions, after, before),
    log,
  });
  /** Прямая переписка владельца видна в разговоре помощника и попадает в ночной разбор. */
  const note = (message) => {
    notes.add(message);
    dream.hear(message);
  };
  const host = new Host({
    store,
    telegram,
    base: cwd,
    notifyLeader: (task, text) => tasks.notifyLeader(task, text),
    notifyClaude: (text) => mailbox.report(text),
    showAsk: ({ id, text }) => journal.add({ from: 'Claude', text, ask: id }),
    taskFolder: ({ id }) => path.join(root, 'tasks', id ?? 'claude'),
    log,
  });
  const watcher = new Watcher({
    store,
    serve: new AfmServe({ hostFile: serveFile, signal: stop.signal }),
    run: (argv, folder) => execute(argv, { cwd: folder, timeoutMs: COMMAND_TIMEOUT_MS, signal: stop.signal }),
    folder: (repo) => host.folder(repo),
    notifyLeader: (task, text) => tasks.notifyLeader(task, text),
    log,
    pollMs,
  });
  const reports = new Reports({ store, telegram, describe: (task) => describeTask(tasks.withProgress(task)), log });
  const brain = new Brain({
    llm: ctx.llm,
    current: modelOf,
    select: (sessionId, model) => ctx.sessionController.selectModel({ sessionId, ...model }),
    sessions: () => [bridge.sessionId, ...tasks.leaders()].filter(Boolean),
    retry: (sessionId) => tasks.retry(sessionId),
    tell: (text) => telegram.send(text, stop.signal).catch((error) => { if (!stop.signal.aborted) log(`модель: ${error.message}`); }),
    state: readJson(brainFile, EMPTY_BRAIN),
    save: (state) => writeJson(brainFile, state),
    log,
  });
  const onEvent = (sessionId, event) => { brain.onEvent(sessionId, event).catch((error) => log(`модель: ${error.message}`)); };
  const tasks = new Tasks({
    store,
    sessions: ctx.sessionController,
    mainSession: () => bridge.sessionId,
    root,
    show,
    host,
    watcher,
    background: new Background(ctx, log),
    restrict: async (sessionId) => { ctx.permissionPresets.setPreset({ sessionId, preset: 'workspace-write' }); },
    toOwner: (text) => telegram.send(text, stop.signal),
    toClaude: (from, text) => mailbox.relay(from, text),
    note,
    created: ({ number, title }) => { notes.add({ task: number, title }); },
    onEvent,
    memory,
    openChannel: ({ id, cwd: folder }) => new ClodikChannel({ id, cwd: folder, root: path.join(root, 'workers'), command: clodik }),
    log,
  });
  const journal = new ClaudeJournal(path.join(root, 'claude-chat.json'), (message) => {
    // Переписка Claude с агентами остаётся в окне «💬 Claude».
    if (message.from === OWNER || message.to === OWNER) note(message);
  });
  const talk = new ClaudeTalk({
    tasks,
    store,
    confirm: (...args) => bridge.questions.confirm(...args),
    report: (text) => mailbox.report(text),
    journal,
    signal: stop.signal,
  });
  const mailbox = new Mailbox({
    folder: mail,
    toOwner: (text) => telegram.send(`${CLAUDE_MARK} ${text}`, stop.signal),
    sendFile: (file, caption) => telegram.sendFile(file, `${CLAUDE_MARK} ${caption}`, stop.signal),
    toMac: (order) => host.runForClaude(order),
    toAgent: (letter) => talk.pass(letter),
    agents: () => listForClaude(tasks.agents()),
    journal,
    log,
  });
  /** Файл владельцу от агента. task: задача агента, у помощника её нет. */
  const sendFile = async ({ file, caption, as_file: asFile }, task) => {
    const found = ownerFile(file, { folder: task?.cwd ?? cwd, data: path.join(root, 'tasks') });
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]);
    await telegram.sendFile(found, task ? `🤖 ${agentName(task)}: ${caption}` : caption, signal, { asFile });
    return `Отправлено владельцу в Telegram: ${path.basename(found)}`;
  };
  const restart = new Restart({
    root,
    running: () => store.commandsIn('running').map(({ command }) => command),
    tell: (text) => telegram.send(text, stop.signal).catch((error) => { if (!stop.signal.aborted) log(`перезапуск: ${error.message}`); }),
  });
  const showAgents = () => {
    const agents = tasks.agents();
    return { text: describeAgents(agents, mailbox.listening), buttons: stopButtons(agents) };
  };
  const showTasks = () => {
    const agents = tasks.agents();
    return { text: describe(agents, 'Активных задач нет. О прошлых спроси помощника словами.'), buttons: stopButtons(agents) };
  };
  const commands = {
    '/claude': (text) => mailbox.send(text),
    '/agents': showAgents,
    // Прежнее имя /agents.
    '/list': showAgents,
    '/tasks': showTasks,
    '/brain': (model) => (model ? brain.use(model) : brain.describe()),
    '/brain_backup': (model) => (model ? brain.setBackup(model) : brain.describe()),
    '/heal': (task) => tasks.heal(task),
    '/log': (task) => (task ? tasks.log(task) : 'Нужен номер агента, он есть в /agents: /log 3'),
    '/memory': () => memory.list(),
    '/dream': () => dream.now(),
    '/agreements': () => host.agreements(),
    '/restart': (word) => restart.ask(word),
    '/stop': () => { tasks.paused = true; return 'Новых поручений не будет, начатое доделают. Продолжить: /start_work'; },
    '/start_work': () => { tasks.paused = false; return 'Поручения снова разрешены.'; },
  };
  const bridge = new ChatBridge({
    sessions: ctx.sessionController,
    telegram,
    state: readJson(stateFile, EMPTY_CHAT),
    save: (state) => writeJson(stateFile, state),
    cwd,
    commands,
    onEvent: (event) => onEvent(bridge.sessionId, event),
    tasks,
    show: showMain,
    decide: (id, key) => host.decide(id, key),
    toClaude: (text) => mailbox.relay('Помощник', text),
    hear: (message) => dream.hear(message),
    pressDream: (id, key) => dream.press(id, key),
    holdTimeout: ({ agent, timeout }) => {
      try { ctx.get('userQuestions')?.holdTimeout(agent, timeout.id); } catch (error) { log(`срок вопроса не снят: ${error.message}`); }
    },
    // Папку mail видит и Claude из контейнера.
    keepFile: (id, name, data) => keepFile(path.join(mail, 'files'), id, name, data),
    transcribe: (audio, signal) => transcribe(audio, { model: path.join(root, 'whisper.bin'), signal }),
    log,
  });
  const stopHeartbeat = keepHeartbeat({ root, telegram: { tokenFile, chatIdFile, apiBase }, unfinished: () => store.activeTasks().length, log });
  ctx.effect(() => async () => {
    stopHeartbeat();
    stop.abort();
    brain.close();
    restart.close();
    mailbox.close();
    await Promise.all([tasks.close(), host.close(), watcher.close(), reports.close(), dream.close()]);
    store.close();
  });
  ctx.effect(() => fixImageLimit(ctx.attachments));
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/dsh-agent/api', handler: desktopApi({ host, questions: bridge.questions, mailbox, journal, tasks }) }));
  ctx.provide('dshAgent', { tasks, host, watcher, reports, mailbox, memory, dream, sendFile });
  guardCodex(ctx, (sessionId) => tasks.isCodex(sessionId));
  // Впереди Desktop: он забирает запрос себе и дальше не передаёт.
  ctx.on('approval/request', (request, next) => bridge.approve(request, next), { prepend: true });
  ctx.on('user-questions/request', (request, next) => bridge.answer(request, next), { prepend: true });
  host.start();
  tasks.start();
  watcher.start();
  reports.start();
  dream.start();
  telegram.setMenu(MENU, stop.signal).catch((error) => { if (!stop.signal.aborted) log(`меню команд: ${error.message}`); });
  bridge.run(stop.signal).catch((error) => log(`чат остановился: ${error.message}`));
}
