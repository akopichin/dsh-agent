import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', leader TEXT, waits_owner INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, task TEXT REFERENCES tasks(id), target TEXT NOT NULL, text TEXT NOT NULL,
    clodik TEXT, state TEXT NOT NULL DEFAULT 'new'
  );
  CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY);
`;

/**
 * Задачи и реплики для главного (main) и ведущих (leader).
 * Состояния реплики: new, sent (лежит в очереди сессии DSH), seen (сессия взяла её в работу).
 * clodik: дословные слова clodik, если реплика их принесла.
 */
export class Store {
  #db;

  constructor(file) {
    this.#db = new DatabaseSync(file);
    // Прежний DSH мог ещё не закрыться.
    this.#db.exec('PRAGMA busy_timeout = 5000');
    this.#db.exec(SCHEMA);
  }

  /** Задача и её первое поручение появляются вместе: сбой не оставит задачу без дела. */
  createTask({ title, cwd }, instructions) {
    const id = randomUUID().slice(0, 8);
    this.#db.exec('BEGIN');
    try {
      this.#run('INSERT INTO tasks (id, title, cwd) VALUES (?, ?, ?)', id, title, cwd);
      this.addEvent(id, 'leader', instructions);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return this.task(id);
  }

  task(id) {
    return this.#get('SELECT * FROM tasks WHERE id = ?', id);
  }

  taskOfLeader(sessionId) {
    return this.#get('SELECT * FROM tasks WHERE leader = ?', sessionId);
  }

  activeTasks() {
    return this.#all("SELECT * FROM tasks WHERE status = 'active' ORDER BY rowid");
  }

  recentTasks() {
    return this.#all("SELECT * FROM tasks ORDER BY status = 'active' DESC, rowid DESC LIMIT 10");
  }

  setLeader(id, sessionId) {
    this.#run('UPDATE tasks SET leader = ? WHERE id = ?', sessionId, id);
  }

  setStatus(id, status) {
    this.#run('UPDATE tasks SET status = ? WHERE id = ?', status, id);
    if (status !== 'active') this.#run("DELETE FROM events WHERE task = ? AND target = 'leader' AND state = 'new'", id);
  }

  setWaitsOwner(id, waits) {
    this.#run('UPDATE tasks SET waits_owner = ? WHERE id = ?', waits ? 1 : 0, id);
  }

  addEvent(task, target, text, clodik = null) {
    this.#run('INSERT INTO events (id, task, target, text, clodik) VALUES (?, ?, ?, ?, ?)', randomUUID(), task, target, text, clodik);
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

  get paused() {
    return this.#get("SELECT name FROM flags WHERE name = 'paused'") !== undefined;
  }

  set paused(value) {
    this.#run(value ? "INSERT OR IGNORE INTO flags VALUES ('paused')" : "DELETE FROM flags WHERE name = 'paused'");
  }

  close() {
    this.#db.close();
  }

  #run(sql, ...values) { this.#db.prepare(sql).run(...values); }

  #get(sql, ...values) { return this.#db.prepare(sql).get(...values); }

  #all(sql, ...values) { return this.#db.prepare(sql).all(...values); }
}
