import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EMPTY_STATE = { sessionId: null, sessionUsed: false, pendingTurn: null, pendingSent: false };

/** Папка исполнителя: состояние, журнал, последний ответ. Пишет в неё только один канал. */
export class WorkerDir {
  #dir;

  constructor(root, id) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Недопустимый id исполнителя: ${id}`);
    this.#dir = path.join(root, id);
    fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
  }

  readState() {
    try {
      return { ...EMPTY_STATE, ...JSON.parse(fs.readFileSync(this.#file('state.json'), 'utf8')) };
    } catch (error) {
      if (error.code === 'ENOENT') return EMPTY_STATE;
      throw error;
    }
  }

  writeState(state) {
    const draft = this.#file('state.json.tmp');
    fs.writeFileSync(draft, JSON.stringify(state, null, 2));
    fs.renameSync(draft, this.#file('state.json'));
  }

  writeAnswer(text) {
    fs.writeFileSync(this.#file('answer.md'), text);
  }

  log(entry) {
    fs.appendFileSync(this.#file('log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  }

  openStderr() {
    return fs.openSync(this.#file('stderr.log'), 'a');
  }

  lock() {
    const owner = readOwner(this.#file('lock'));
    if (owner !== '' && owner === processIdentity(Number.parseInt(owner, 10))) {
      throw new Error(`Канал ${path.basename(this.#dir)} уже открыт процессом ${owner}`);
    }
    fs.rmSync(this.#file('lock'), { force: true });
    fs.writeFileSync(this.#file('lock'), processIdentity(process.pid), { flag: 'wx' });
  }

  unlock() {
    fs.rmSync(this.#file('lock'), { force: true });
  }

  #file(name) {
    return path.join(this.#dir, name);
  }
}

function readOwner(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** Pid с временем запуска: после перезагрузки тот же pid достаётся другому процессу. */
function processIdentity(pid) {
  try {
    const startedAt = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return `${pid} ${startedAt.trim()}`;
  } catch {
    return null;
  }
}
