import { spawn } from 'node:child_process';

const OUTPUT_LIMIT = 5_000_000;
const QUIET = {
  GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat', GIT_EDITOR: 'true', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1',
};

/** Запускает программу без оболочки. Возвращает { code, output, stdout }: output вместе с ошибками, stdout без них. code: null, если не уложилась во время или не запустилась. */
export function execute([program, ...args], { cwd, timeoutMs, signal }) {
  if (signal?.aborted) return Promise.resolve({ code: null, output: '[остановлено вместе с DSH]', stdout: '' });
  return new Promise((resolve) => {
    // Своя группа процессов: остановить нужно и потомков.
    const child = spawn(program, args, { cwd, env: { ...process.env, ...QUIET }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    let stdout = '';
    let ending = '';
    const add = (chunk) => { output = (output + chunk).slice(-OUTPUT_LIMIT); };
    child.stdout.setEncoding('utf8').on('data', add).on('data', (chunk) => { stdout = (stdout + chunk).slice(-OUTPUT_LIMIT); });
    child.stderr.setEncoding('utf8').on('data', add);
    const kill = (reason) => {
      ending = reason;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* уже закончилась */ }
      // Потомок в своей сессии выжил бы и держал вывод открытым.
      child.stdout.destroy();
      child.stderr.destroy();
      finish(null);
    };
    const timer = setTimeout(() => kill(`\n[остановлено: дольше ${Math.round(timeoutMs / 1000)} с]`), timeoutMs);
    const onAbort = () => kill('\n[остановлено вместе с DSH]');
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: ending ? null : code, output: redact(output + ending), stdout: redact(stdout) });
    };
    child.on('error', (error) => { ending = `[не запустилась: ${error.message}]`; finish(null); });
    child.on('close', finish);
  });
}

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(gh[pousr]_|github_pat_|glpat-|sk-|xox[a-z]-|npm_|AKIA)[\w-]{12,}/g,
  /\b\d{8,10}:[\w-]{35}\b/g,
  /(?<=\bBearer\s+)[\w.~+/=-]{12,}/gi,
  /(?<=:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/g,
];

/** Закрывает похожее на ключи: вывод читает модель. */
export function redact(text) {
  return SECRETS.reduce((result, pattern) => result.replaceAll(pattern, '[секрет скрыт]'), text);
}
