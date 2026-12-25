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

/**
 * Закрывает push из терминала Codex и его подагентов. Остальные разговоры DSH не затрагивает.
 * isCodex(sessionId) отвечает, идёт ли разговор от Codex. Это защита от ошибки, а не от умысла.
 */
export function guardCodex(ctx, isCodex) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    const refusal = exec.name === 'bash' && isCodex(exec.agent?.session.id) && refusalFor(String(exec.arguments?.command ?? ''));
    return refusal ? { kind: 'deny', reason: refusal } : next();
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
