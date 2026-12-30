import os from 'node:os';
import path from 'node:path';

import { PUSH } from './host-command.js';

/** Push, GitHub и публикации идут через host_run: там кнопка владельца и договорённости. */
const HOST_ONLY = [
  PUSH,
  /\bgh\s+(pr|release|api|auth|run|repo|issue|workflow|secret|variable)\b/,
  /\bmake\s[^\n;|&]*\brelease/,
  /\b(npm|pnpm|yarn|cargo)\s+publish\b/,
  /\bdocker\s[^\n;|&]*\bpush\b/,
];
const REFUSAL = 'Push, gh, публикации и релизы из терминала закрыты. Выполни эту команду отдельно через host_run. Если ты подагент, верни её тому, кто дал тебе работу.';
const PUSH_ADDRESSES = ['git@', 'ssh://', 'https://', 'http://', 'git://', 'file://', '/'];

/**
 * Окружение терминала Codex. Адрес push подменён на несуществующий, поэтому push не пройдёт и из скрипта.
 * Кэши лежат во временной папке: в обычные песочница DSH писать не даёт.
 */
export function guardedEnv(cache = path.join(os.tmpdir(), 'dsh-agent-cache')) {
  const env = {
    GIT_CONFIG_COUNT: String(PUSH_ADDRESSES.length),
    GIT_TERMINAL_PROMPT: '0',
    GH_TOKEN: 'blocked-use-host_run',
    GOCACHE: path.join(cache, 'go-build'),
    GOLANGCI_LINT_CACHE: path.join(cache, 'golangci-lint'),
    npm_config_cache: path.join(cache, 'npm'),
  };
  for (const [index, address] of PUSH_ADDRESSES.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = 'url.push-blocked://.pushInsteadOf';
    env[`GIT_CONFIG_VALUE_${index}`] = address;
  }
  return env;
}

export const refusalFor = (command) => (HOST_ONLY.some((pattern) => pattern.test(command)) ? REFUSAL : null);

/** По этой причине вопрос владельцу узнаёт, что разрешение действует на всю задачу. */
export const COMPUTER_REASON = 'Управление приложениями на Mac: клики, текст, скриншоты. Разрешишь, и до конца этой задачи программы спрашивать не будут. Доступ к каждому приложению DSH спросит отдельно.';
const MCP = /^mcp__.+?__(.+)$/;
const READS = ['get', 'list', 'read', 'search', 'find', 'view', 'show', 'describe', 'fetch', 'status', 'count'];
const CHANGES = ['create', 'update', 'delete', 'remove', 'write', 'set', 'add', 'edit', 'send', 'post', 'merge', 'push', 'run', 'execute', 'move', 'close', 'publish', 'upload'];
// DSH обрезает длинное имя и ставит в конец хеш: обрезанное могло быть важным.
const CUT_NAME = /_[\da-f]{12}$/;

/**
 * Нужна ли кнопка владельца. DSH не передаёт, меняет ли инструмент MCP что-нибудь, поэтому судим по имени:
 * без спроса идёт только то, что явно читает.
 */
export function needsOwner(name) {
  if (/^cua(_|$)/.test(name)) return true;
  const [, tool] = MCP.exec(name) ?? [];
  if (tool === undefined || tool === 'load_tools') return false;
  const words = tool.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z]+/);
  const reads = words.slice(0, 2).some((word) => READS.includes(word)) && !words.some((word) => CHANGES.includes(word));
  return !reads || CUT_NAME.test(name);
}

/**
 * Закрывает push из терминала Codex и его подагентов. Остальные разговоры DSH не затрагивает.
 * Инструменты MCP, которые могут что-то изменить, и управление компьютером спрашивают владельца, подагентам DSH в этом отказывает.
 * isCodex(sessionId) отвечает, идёт ли разговор от Codex. Это защита от ошибки, а не от умысла.
 */
export function guardCodex(ctx, isCodex) {
  /** Разговоры, где владелец разрешил управлять приложениями. После перезапуска DSH спросит снова. */
  const computerAllowed = new Set();
  ctx.on('tools/pre-execute', async (exec, next) => {
    const sessionId = exec.agent?.session.id;
    if (!isCodex(sessionId)) return next();
    const refusal = exec.name === 'bash' && refusalFor(String(exec.arguments?.command ?? ''));
    if (refusal) return { kind: 'deny', reason: refusal };
    const decision = await next();
    if (decision.kind !== 'allow' || !needsOwner(exec.name)) return decision;
    if (!/^cua(_|$)/.test(exec.name)) return { kind: 'ask', reason: 'Инструмент может что-то изменить за пределами проекта' };
    // Шаг внутри программы cua_run_code. Раз она выполняется, владелец её разрешил.
    const inside = exec.rootCallId !== undefined && exec.rootCallId !== exec.callId;
    if (inside) computerAllowed.add(sessionId);
    return computerAllowed.has(sessionId) ? decision : { kind: 'ask', reason: COMPUTER_REASON };
  }, { prepend: true });
  // Место, где DSH собирает любую команду терминала, в том числе фоновую.
  ctx.effect(() => {
    const { shell } = ctx;
    const original = shell.resolve;
    shell.resolve = function resolve(request) {
      const guarded = isCodex(request.dshEnv?.DSH_SESSION_ID) ? { ...request, env: { ...request.env, ...guardedEnv() } } : request;
      return original.call(this, guarded);
    };
    return () => { shell.resolve = original; };
  });
}
