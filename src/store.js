import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', leader TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), target TEXT NOT NULL, text TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY);
`;

/** Задачи и реплики, которые ещё надо доставить главному (main) или ведущему (leader). */
export class Store {
  #db;

  constructor(file) {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`PRAGMA journal_mode = WAL; ${SCHEMA}`);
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
    if (status !== 'active') this.#run("DELETE FROM events WHERE task = ? AND target = 'leader' AND delivered = 0", id);
  }

  addEvent(task, target, text) {
    this.#run('INSERT INTO events (id, task, target, text) VALUES (?, ?, ?, ?)', randomUUID(), task, target, text);
  }

  pendingEvents() {
    return this.#all('SELECT * FROM events WHERE delivered = 0 ORDER BY rowid');
  }

  markDelivered(id) {
    this.#run('UPDATE events SET delivered = 1 WHERE id = ?', id);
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
