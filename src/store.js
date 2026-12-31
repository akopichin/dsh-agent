import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const COMMANDS = `
  CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY, task TEXT REFERENCES tasks(id), repo TEXT NOT NULL, folder TEXT NOT NULL, command TEXT NOT NULL,
    plan TEXT NOT NULL, question TEXT NOT NULL, state TEXT NOT NULL, asked_at INTEGER NOT NULL, reminded INTEGER NOT NULL DEFAULT 0, message INTEGER
  );`;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', leader TEXT, waits_owner INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, task TEXT REFERENCES tasks(id), target TEXT NOT NULL, text TEXT NOT NULL,
    clodik TEXT, state TEXT NOT NULL DEFAULT 'new'
  );
  ${COMMANDS}
  CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY, task TEXT REFERENCES tasks(id), repo TEXT NOT NULL, actions TEXT NOT NULL, command TEXT,
    question TEXT NOT NULL, state TEXT NOT NULL, message INTEGER
  );
  CREATE TABLE IF NOT EXISTS watches (
    id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reports (task TEXT PRIMARY KEY REFERENCES tasks(id), every_ms INTEGER NOT NULL, next_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS talk (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, speaker TEXT NOT NULL, listener TEXT NOT NULL, text TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, quote TEXT NOT NULL, said_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'open', remind_at INTEGER, reminded INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS marks (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY);
`;

/** Начало id реплики, написанной агенту напрямую. */
const DIRECT = { owner: 'direct-', claude: 'claude-' };
/** Кому сразу уйдёт ответ на реплику: owner, claude или никому. */
export const askedBy = (eventId) => Object.keys(DIRECT).find((from) => eventId.startsWith(DIRECT[from]));

// number: короткий номер, по которому владелец обращается к агенту.
const TASKS = 'SELECT rowid AS number, * FROM tasks';

/**
 * Задачи и реплики для главного (main) и ведущих (leader). Задачу ведёт сам Codex (worker: codex) или ведущий вместе с clodik.
 * Состояния реплики: new, sent (лежит в очереди сессии DSH), seen (сессия взяла её в работу).
 * Состояния команды для Mac: waiting (ждёт кнопки), running, done, failed, rejected, unclear (сбой посреди выполнения).
 * task пуст у команды от Claude из почты.
 * Договорённость: waiting, active, closed. task пуст у постоянной, command задан у «всегда разрешать такую».
 * clodik: дословные слова clodik, если реплика их принесла.
 */
export class Store {
  #db;

  constructor(file) {
    this.#db = new DatabaseSync(file);
    // Прежний DSH мог ещё не закрыться.
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec(SCHEMA);
    // Задачи прежних версий все вёл clodik.
    const known = this.#all('PRAGMA table_info(tasks)').some(({ name }) => name === 'worker');
    if (!known) this.#db.exec("ALTER TABLE tasks ADD COLUMN worker TEXT NOT NULL DEFAULT 'clodik'");
    // Раньше команда без задачи была невозможна, а снять NOT NULL в SQLite можно, только пересоздав таблицу.
    const strict = this.#all('PRAGMA table_info(commands)').some((column) => column.name === 'task' && column.notnull);
    if (strict) this.#db.exec(`BEGIN; ALTER TABLE commands RENAME TO old_commands; ${COMMANDS} INSERT INTO commands SELECT * FROM old_commands; DROP TABLE old_commands; COMMIT`);
  }

  /** Задача и её первое поручение появляются вместе: сбой не оставит задачу без дела. */
  createTask({ title, cwd, worker }, instructions) {
    const id = randomUUID().slice(0, 8);
    this.#db.exec('BEGIN');
    try {
      this.#run('INSERT INTO tasks (id, title, cwd, worker) VALUES (?, ?, ?, ?)', id, title, cwd, worker);
      this.addEvent(id, 'leader', instructions);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return this.task(id);
  }

  task(id) {
    return this.#get(`${TASKS} WHERE id = ?`, id);
  }

  taskByNumber(number) {
    return this.#get(`${TASKS} WHERE rowid = ?`, number);
  }

  taskOfLeader(sessionId) {
    return this.#get(`${TASKS} WHERE leader = ?`, sessionId);
  }

  activeTasks() {
    return this.#all(`${TASKS} WHERE status = 'active' ORDER BY rowid`);
  }

  recentTasks() {
    return this.#all(`${TASKS} ORDER BY status = 'active' DESC, rowid DESC LIMIT 10`);
  }

  setLeader(id, sessionId) {
    this.#run('UPDATE tasks SET leader = ? WHERE id = ?', sessionId, id);
  }

  setStatus(id, status) {
    this.#run('UPDATE tasks SET status = ? WHERE id = ?', status, id);
    if (status !== 'active') this.#run("DELETE FROM events WHERE task = ? AND target = 'leader' AND state = 'new'", id);
    if (status !== 'active') this.#run('DELETE FROM reports WHERE task = ?', id);
  }

  setWaitsOwner(id, waits) {
    this.#run('UPDATE tasks SET waits_owner = ? WHERE id = ?', waits ? 1 : 0, id);
  }

  addEvent(task, target, text, clodik = null) {
    this.#run('INSERT INTO events (id, task, target, text, clodik) VALUES (?, ?, ?, ?, ?)', randomUUID(), task, target, text, clodik);
  }

  /** from: owner или claude. task: null у помощника. */
  addDirect(task, from, text) {
    this.#run('INSERT INTO events (id, task, target, text) VALUES (?, ?, ?, ?)', `${DIRECT[from]}${randomUUID()}`, task, task === null ? 'main' : 'leader', text);
  }

  /** Прерывание могло выбросить то, что ведущий ещё не прочитал. Новый id нужен, потому что повтор старого DSH отбрасывает. */
  resendUnseen(task) {
    for (const { id } of this.#all("SELECT id FROM events WHERE task = ? AND target = 'leader' AND state = 'sent'", task)) {
      this.#run("UPDATE events SET id = ?, state = 'new' WHERE id = ?", `${DIRECT[askedBy(id)] ?? ''}${randomUUID()}`, id);
    }
  }

  newEvents() {
    return this.#all("SELECT * FROM events WHERE state = 'new' ORDER BY rowid");
  }

  /** Сессия могла взять реплику раньше, чем вернулся вызов: seen не откатывается. */
  markSent(id) {
    this.#run("UPDATE events SET state = 'sent' WHERE id = ? AND state = 'new'", id);
  }

  markSeen(id) {
    this.#run("UPDATE events SET state = 'seen' WHERE id = ?", id);
  }

  /** Реплики главному, которые остались в очереди его сессии. */
  sentToMain() {
    return this.#all("SELECT id FROM events WHERE target = 'main' AND state = 'sent'").map(({ id }) => id);
  }

  leaderHasUnseen(task) {
    return this.#get("SELECT id FROM events WHERE task = ? AND target = 'leader' AND state <> 'seen'", task) !== undefined;
  }

  /** Последние слова clodik, которые ведущий уже прочитал. */
  lastSeenClodik(task) {
    return this.#get("SELECT clodik FROM events WHERE task = ? AND clodik IS NOT NULL AND state = 'seen' ORDER BY rowid DESC", task)?.clodik;
  }

  /** Последние слова clodik, прочитал их ведущий или нет. */
  lastClodik(task) {
    return this.#get('SELECT clodik FROM events WHERE task = ? AND clodik IS NOT NULL ORDER BY rowid DESC', task)?.clodik;
  }

  addCommand({ task, repo, folder, command, plan, question, state }) {
    const id = randomUUID().slice(0, 8);
    this.#run(
      'INSERT INTO commands (id, task, repo, folder, command, plan, question, state, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, task, repo, folder, command, JSON.stringify(plan), question, state, Date.now(),
    );
    return this.command(id);
  }

  command(id) {
    return this.#command(this.#get('SELECT * FROM commands WHERE id = ?', id));
  }

  commandsIn(state) {
    return this.#all('SELECT * FROM commands WHERE state = ? ORDER BY rowid', state).map((row) => this.#command(row));
  }

  /** true, если команда была в состоянии from: второе нажатие кнопки ничего не меняет. */
  moveCommand(id, from, to) {
    return this.#db.prepare('UPDATE commands SET state = ? WHERE id = ? AND state = ?').run(to, id, from).changes === 1;
  }

  markReminded(id) {
    this.#run('UPDATE commands SET reminded = 1 WHERE id = ?', id);
  }

  /** actions: список действий. */
  addGrant({ task = null, repo, actions, command = null, question = '', state }) {
    const id = randomUUID().slice(0, 8);
    this.#run('INSERT INTO grants (id, task, repo, actions, command, question, state) VALUES (?, ?, ?, ?, ?, ?, ?)', id, task, repo, JSON.stringify(actions), command, question, state);
    return this.grant(id);
  }

  grant(id) {
    return this.#grant(this.#get('SELECT * FROM grants WHERE id = ?', id));
  }

  grantsIn(state) {
    return this.#all('SELECT * FROM grants WHERE state = ? ORDER BY rowid', state).map((row) => this.#grant(row));
  }

  /** Сообщение Telegram с кнопками под вопросом. */
  setMessage(id, message) {
    this.#run('UPDATE commands SET message = ? WHERE id = ?', message, id);
    this.#run('UPDATE grants SET message = ? WHERE id = ?', message, id);
  }

  moveGrant(id, from, to) {
    return this.#db.prepare('UPDATE grants SET state = ? WHERE id = ? AND state = ?').run(to, id, from).changes === 1;
  }

  /** commands: точный текст и вид команды, подходит любое. */
  isGranted({ task, repo, action, commands }) {
    return this.#get(
      "SELECT id FROM grants WHERE state = 'active' AND repo = ? AND (task IS NULL OR task = ?) AND EXISTS (SELECT 1 FROM json_each(actions) WHERE value = ?) AND (command IS NULL OR command IN (SELECT value FROM json_each(?)))",
      repo, task, action, JSON.stringify(commands),
    ) !== undefined;
  }

  /** Наблюдение за раном afm (run) или проверками коммита (ci). Поля data описаны в Watcher. */
  addWatch(task, kind, data) {
    const id = randomUUID().slice(0, 8);
    this.#run('INSERT INTO watches (id, task, kind, data) VALUES (?, ?, ?, ?)', id, task, kind, JSON.stringify(data));
    return this.watch(id);
  }

  watch(id) {
    return this.#watch(this.#get('SELECT * FROM watches WHERE id = ?', id));
  }

  /** Только действующие. */
  watches() {
    return this.#all("SELECT * FROM watches WHERE state = 'active' ORDER BY rowid").map((row) => this.#watch(row));
  }

  updateWatch(id, change) {
    this.#run('UPDATE watches SET data = ? WHERE id = ?', JSON.stringify({ ...this.watch(id).data, ...change }), id);
  }

  closeWatch(id) {
    this.#run("UPDATE watches SET state = 'closed' WHERE id = ?", id);
  }

  /** everyMs: 0 убирает отчёт. */
  setReport(task, everyMs, nextAt) {
    if (everyMs === 0) this.#run('DELETE FROM reports WHERE task = ?', task);
    else this.#run('INSERT OR REPLACE INTO reports (task, every_ms, next_at) VALUES (?, ?, ?)', task, everyMs, nextAt);
  }

  dueReports(now) {
    return this.#all('SELECT * FROM reports WHERE next_at <= ?', now);
  }

  delayReport(task, nextAt) {
    this.#run('UPDATE reports SET next_at = ? WHERE task = ?', nextAt, task);
  }

  addTalk({ at, from, to, text }) {
    this.#run('INSERT INTO talk (at, speaker, listener, text) VALUES (?, ?, ?, ?)', at, from, to, text);
  }

  /** Докуда прочитаны разговоры в терминале. undefined: ещё ни разу. */
  get terminalReadAt() {
    return this.#get("SELECT at FROM marks WHERE name = 'terminal'")?.at;
  }

  addTerminalTalk(messages, readAt) {
    this.#db.exec('BEGIN');
    try {
      messages.forEach((message) => this.addTalk(message));
      this.#run("INSERT OR REPLACE INTO marks (name, at) VALUES ('terminal', ?)", readAt);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Ещё не разобранные сообщения не позже before. */
  newTalk(before) {
    return this.#all('SELECT * FROM talk WHERE seen = 0 AND at <= ? ORDER BY at, id', before);
  }

  /** Удаляет разобранное старше before. */
  forgetTalk(before) {
    this.#run('DELETE FROM talk WHERE seen = 1 AND at < ?', before);
  }

  /** Записи из разговоров, поля и состояния описаны в Dream. */
  notes() {
    return this.#all('SELECT * FROM notes ORDER BY id');
  }

  note(id) {
    return this.#get('SELECT * FROM notes WHERE id = ?', id);
  }

  /** Итог разбора и отметка о прочитанном появляются вместе: сбой не потеряет и не задвоит записи. */
  saveNotes({ added, closed, read }) {
    this.#db.exec('BEGIN');
    try {
      for (const { kind, text, quote, saidAt, remindAt } of added) {
        this.#run('INSERT INTO notes (kind, text, quote, said_at, remind_at) VALUES (?, ?, ?, ?, ?)', kind, text, quote, saidAt, remindAt);
      }
      for (const id of closed) this.moveNote(id, 'open', 'closing');
      for (const id of read) this.#run('UPDATE talk SET seen = 1 WHERE id = ?', id);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  moveNote(id, from, to) {
    return this.#db.prepare('UPDATE notes SET state = ? WHERE id = ? AND state = ?').run(to, id, from).changes === 1;
  }

  /** at: null больше не напоминает. */
  remindNote(id, at, reminded) {
    this.#run('UPDATE notes SET remind_at = ?, reminded = ? WHERE id = ?', at, reminded, id);
  }

  get paused() {
    return this.#get("SELECT name FROM flags WHERE name = 'paused'") !== undefined;
  }

  set paused(value) {
    this.#run(value ? "INSERT OR IGNORE INTO flags VALUES ('paused')" : "DELETE FROM flags WHERE name = 'paused'");
  }

  close() {
    this.#db.close();
  }

  #grant(row) { return row && { ...row, actions: JSON.parse(row.actions) }; }

  #command(row) { return row && { ...row, plan: JSON.parse(row.plan) }; }

  #watch(row) { return row && { ...row, data: JSON.parse(row.data) }; }

  #run(sql, ...values) { this.#db.prepare(sql).run(...values); }

  #get(sql, ...values) { return this.#db.prepare(sql).get(...values); }

  #all(sql, ...values) { return this.#db.prepare(sql).all(...values); }
}
