import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { classify } from './host-command.js';
import { execute } from './host-process.js';
import { readJson } from './json-file.js';

const GIT_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const REMIND_AFTER_MS = 60 * 60_000;
const REMIND_CHECK_MS = 60_000;
const ANSWER_LIMIT = 8000;
// Длиннее с телефона не прочитать, а разрешать непрочитанное нельзя.
const QUESTION_LIMIT = 10_000;

/** Действия, о которых можно договориться заранее. */
export const ACTIONS = {
  push_branch: 'push рабочих веток',
  push_main: 'push в основную ветку',
  open_pr: 'открытие PR',
  merge: 'слияние PR',
  tag: 'теги',
  release: 'релиз',
  delete: 'удаление веток и тегов',
};
const EASY = ['push_branch', 'open_pr'];

const ONCE = { key: 'once', label: 'Разрешить один раз' };
const TASK = { key: 'task', label: 'До конца задачи' };
const ALWAYS = { key: 'always', label: 'Всегда в этом проекте' };
const REJECT = { key: 'reject', label: 'Отклонить' };
const AGREE = [{ key: 'yes', label: 'Да' }, { key: 'reject', label: 'Нет' }];

/** Команды на Mac: безопасные выполняет сразу, на остальные нужна договорённость или кнопка владельца. */
export class Host {
  #store;
  #telegram;
  #base;
  #notifyLeader;
  #taskFolder;
  #log;
  #timeoutMs;
  #stop = new AbortController();
  #running = new Set();
  #reminder;

  /** base: папка, внутри которой лежат все проекты. notifyLeader(task, текст), taskFolder(task): папка данных задачи. */
  constructor({ store, telegram, base, notifyLeader, taskFolder, log = () => {}, timeoutMs = COMMAND_TIMEOUT_MS }) {
    this.#store = store;
    this.#telegram = telegram;
    this.#base = fs.realpathSync(base);
    this.#notifyLeader = notifyLeader;
    this.#taskFolder = taskFolder;
    this.#log = log;
    this.#timeoutMs = timeoutMs;
  }

  /** Разбирается с тем, что прервал перезапуск DSH. */
  start() {
    for (const command of this.#store.commandsIn('running')) this.#track(this.#recover(command));
    for (const question of this.#waiting()) if (question.message === null) this.#track(this.#show(question));
    this.#reminder = setInterval(() => this.remind(), REMIND_CHECK_MS);
    this.#reminder.unref();
  }

  async close() {
    clearInterval(this.#reminder);
    this.#stop.abort();
    await Promise.all(this.#running);
  }

  /** Задача ждёт команду или кнопку. */
  busy(taskId) {
    return ['waiting', 'running'].some((state) => this.#store.commandsIn(state).some(({ task }) => task === taskId));
  }

  /** Возвращается сразу, вывод приходит ведущему отдельной репликой. */
  async run(task, { repo, command }) {
    if (this.#store.paused) throw new Error('Владелец остановил новые поручения командой /stop');
    const { folder, id: repoId } = await this.#repo(repo);
    const verdict = classify(command, await this.#names(folder));
    if (verdict.refuse) throw new Error(verdict.refuse);
    const plan = await this.#pin(folder, verdict);
    const question = await this.#commandQuestion(task, folder, command, plan);
    if (question.length > QUESTION_LIMIT) throw new Error('Команда слишком длинная, владелец не сможет её прочитать. Раздели её');
    // Пока читали репозиторий, задачу могли остановить.
    if (this.#store.task(task.id).status !== 'active') throw new Error('Задача уже остановлена');
    const allowed = plan.needs.every((action) => this.#store.isGranted({ task: task.id, repo: repoId, action, command }));
    const saved = this.#store.addCommand({ task: task.id, repo: repoId, folder, command, plan, question, state: allowed ? 'running' : 'waiting' });
    if (allowed) {
      this.#track(this.#perform(saved));
      return 'Запущено. Вывод придёт отдельной репликой, ждать его не нужно.';
    }
    this.#track(this.#show(this.#asQuestion(saved)));
    return 'Нужно разрешение владельца, я уже спросил. Закончи ответ: решение и вывод придут отдельной репликой.';
  }

  /** Предлагает владельцу договорённость. task: null означает постоянную. */
  async propose(task, repo, actions) {
    const unknown = actions.filter((action) => !Object.hasOwn(ACTIONS, action));
    if (actions.length === 0 || unknown.length > 0) throw new Error(`Договориться можно только об этом: ${Object.keys(ACTIONS).join(', ')}`);
    const { folder, id } = await this.#repo(repo);
    const term = task ? `До конца задачи «${task.title}»` : 'Всегда, пока не отменишь,';
    const question = `📌 ${term} без вопросов: ${actions.map((action) => ACTIONS[action]).join(', ')}?\n\nПроект: ${folder}`;
    const grant = this.#store.addGrant({ task: task?.id, repo: id, actions, question, state: 'waiting' });
    this.#track(this.#show(this.#asQuestion(grant)));
    return 'Предложил владельцу, он ответит кнопкой. До этого договорённости нет.';
  }

  agreements() {
    const grants = this.#store.grantsIn('active');
    if (grants.length === 0) return 'Договорённостей нет, обо всём важном спрашиваю.';
    return grants.map(({ id, task, repo, actions, command }) => {
      const what = command ?? actions.map((action) => ACTIONS[action]).join(', ');
      return `${id}: ${what}, ${path.basename(path.dirname(repo))}, ${task ? `задача «${this.#store.task(task).title}»` : 'всегда'}`;
    }).join('\n');
  }

  cancelAgreement(id) {
    if (!this.#store.moveGrant(id, 'active', 'closed')) throw new Error('Такой договорённости нет');
  }

  /** Открытые вопросы: [{ id, text, options }]. */
  pending() {
    return this.#waiting().map(({ id, text, options }) => ({ id, text, options }));
  }

  /** Решение владельца. false: вопрос уже закрыт или такого ответа нет. */
  decide(id, key) {
    const question = this.#waiting().find((item) => item.id === id);
    if (!question?.options.some((option) => option.key === key)) return false;
    if (question.message !== null) this.#telegram.removeButtons(question.message);
    const { command, grant } = question;
    if (grant) {
      this.#store.moveGrant(id, 'waiting', key === 'yes' ? 'active' : 'closed');
      this.#tell(key === 'yes' ? '📌 Договорились. Отменить можно словами, список: /agreements' : 'Хорошо, буду спрашивать каждый раз.');
      return true;
    }
    if (key === 'reject') {
      this.#store.moveCommand(id, 'waiting', 'rejected');
      this.#tell(`Отклонено: ${command.command}`);
      this.#reply(command, 'владелец отклонил', 'Не повторяй её и не ищи обход. Если без неё никак, спроси владельца через ask_owner.');
      return true;
    }
    if (key === 'task') this.#store.addGrant({ task: command.task, repo: command.repo, actions: command.plan.needs, state: 'active' });
    if (key === 'always') this.#store.addGrant({ repo: command.repo, actions: ['ask'], command: command.command, state: 'active' });
    this.#store.moveCommand(id, 'waiting', 'running');
    this.#track(this.#perform(command));
    return true;
  }

  /** Задача закончилась: её вопросы и договорённости закрываются. */
  taskEnded(taskId) {
    for (const { id, message, command, grant } of this.#waiting()) {
      if ((command ?? grant).task !== taskId) continue;
      if (command) this.#store.moveCommand(id, 'waiting', 'rejected');
      else this.#store.moveGrant(id, 'waiting', 'closed');
      if (message !== null) this.#telegram.removeButtons(message);
    }
    for (const { id, task } of this.#store.grantsIn('active')) if (task === taskId) this.#store.moveGrant(id, 'active', 'closed');
  }

  /** Запоминает ветки и теги проекта до начала задачи. */
  async remember(task) {
    const refs = await this.#refs(task.cwd);
    fs.writeFileSync(path.join(this.#taskFolder(task), 'refs.json'), JSON.stringify({ refs }));
  }

  /** Что изменилось за время задачи помимо команд, которые выполнил сам плагин. Пусто: ничего. */
  async otherChanges(task) {
    const { refs: before } = readJson(path.join(this.#taskFolder(task), 'refs.json'), { refs: null });
    if (before === null) return '';
    const after = await this.#refs(task.cwd);
    if (after === null) return 'Сверить ветки и теги не удалось.';
    const own = this.#store.commandsIn('done').filter((command) => command.task === task.id).flatMap(({ plan }) => plan.push.map(({ dst, sha }) => `origin ${dst} ${sha}`));
    const changed = Object.keys({ ...before, ...after }).filter((name) => before[name] !== after[name] && !own.includes(`${name} ${after[name]}`));
    return changed.length === 0 ? '' : `Кроме моих push за это время изменилось: ${changed.join(', ')}.`;
  }

  /** Основная ветка здесь и на сервере, теги на сервере. null: не репозиторий или нет сети. */
  async #refs(folder) {
    const { defaultBranches } = await this.#names(folder);
    const [local, remote] = await Promise.all([
      this.#read(folder, 'for-each-ref', '--format=%(objectname)%09%(refname)', ...defaultBranches.map((name) => `refs/heads/${name}`)),
      this.#read(folder, 'ls-remote', 'origin', ...defaultBranches.map((name) => `refs/heads/${name}`), 'refs/tags/*'),
    ]);
    if (local === null || remote === null) return null;
    const parse = (text, prefix) => text.split('\n').map((line) => line.split('\t')).filter(([, name]) => name && !name.endsWith('^{}')).map(([sha, name]) => [`${prefix}${name}`, sha]);
    return Object.fromEntries([...parse(local, ''), ...parse(remote, 'origin ')]);
  }

  /** Одно напоминание о команде, которая ждёт больше часа. */
  remind(now = Date.now()) {
    for (const { id, asked_at: asked, reminded, command } of this.#store.commandsIn('waiting')) {
      if (reminded || now - asked < REMIND_AFTER_MS) continue;
      this.#store.markReminded(id);
      this.#tell(`⏰ Больше часа жду разрешения:\n\n${command}`);
    }
  }

  #waiting() {
    return [...this.#store.commandsIn('waiting'), ...this.#store.grantsIn('waiting')].map((row) => this.#asQuestion(row));
  }

  #asQuestion(row) {
    const { id, question: text, message } = row;
    return row.plan ? { id, text, message, options: commandOptions(row.plan), command: row } : { id, text, message, options: AGREE, grant: row };
  }

  async #show({ id, text, options }) {
    const buttons = options.map(({ key, label }) => ({ label, data: `host:${id}:${key}` }));
    const { message_id: message } = await this.#telegram.send(text, this.#stop.signal, { buttons, plain: true });
    this.#store.setMessage(id, message);
    // Пока сообщение шло, владелец мог ответить в Desktop.
    if (!this.#waiting().some((question) => question.id === id)) this.#telegram.removeButtons(message);
  }

  async #perform({ id, folder, command, plan, task }) {
    const argv = plan.argv ?? ['/bin/sh', '-c', command];
    const { code, output } = await execute(argv, { cwd: folder, timeoutMs: this.#timeoutMs, signal: this.#stop.signal });
    // Исход прерванной вместе с DSH команды выяснит следующий запуск.
    if (this.#stop.signal.aborted) return;
    this.#store.moveCommand(id, 'running', code === 0 ? 'done' : 'failed');
    const file = path.join(this.#taskFolder({ id: task }), 'commands', `${id}.log`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `$ ${command}\n\n${output}`);
    const shown = output.length > ANSWER_LIMIT ? `[начало пропущено]\n${output.slice(-ANSWER_LIMIT)}` : output;
    this.#reply({ task, command }, code === null ? 'не закончилась' : `код ${code}`, shown.trim() || '(вывода нет)');
    if (plan.needs.length > 0) this.#tell(`${code === 0 ? '📤 Выполнено' : '⚠️ Не получилось'}: ${command}${code === 0 ? '' : `\n\n${output.slice(-1000).trim()}`}`);
  }

  /** DSH упал посреди команды. Повторять вслепую нельзя, а про push можно спросить сервер. */
  async #recover({ id, folder, command, plan, task }) {
    const pushed = plan.push.length > 0 && await this.#isPushed(folder, plan.push);
    if (this.#stop.signal.aborted) return;
    this.#store.moveCommand(id, 'running', pushed ? 'done' : 'unclear');
    const text = pushed
      ? 'DSH перезапускался, но push дошёл: на сервере нужный коммит.'
      : 'DSH перезапустился посреди команды, чем она закончилась, неизвестно. Сначала проверь состояние, вслепую не повторяй.';
    this.#reply({ task, command }, pushed ? 'выполнена' : 'исход неизвестен', text);
    this.#tell(`${pushed ? '📤 Выполнено' : '⚠️ DSH перезапустился посреди команды, исход неизвестен'}: ${command}`);
  }

  async #isPushed(folder, refs) {
    const { code, output } = await this.#git(folder, 'ls-remote', 'origin', ...refs.map(({ dst }) => dst));
    return code === 0 && refs.every(({ sha, dst }) => output.split('\n').includes(`${sha}\t${dst}`));
  }

  #reply({ task, command }, outcome, text) {
    this.#notifyLeader(this.#store.task(task), `[команда на Mac, ${outcome}]\n\n$ ${command}\n\n${text}`);
  }

  #tell(text) {
    this.#track(this.#telegram.send(text, this.#stop.signal, { plain: true }));
  }

  /** Фоновая работа: её сбой не должен уронить DSH, а close() её дожидается. */
  #track(work) {
    const tracked = work.catch((error) => {
      if (!this.#stop.signal.aborted) this.#log(`команды на Mac: ${error.message}`);
    }).finally(() => this.#running.delete(tracked));
    this.#running.add(tracked);
  }

  #git(folder, ...args) {
    return execute(['git', ...args], { cwd: folder, timeoutMs: GIT_TIMEOUT_MS, signal: this.#stop.signal });
  }

  async #read(folder, ...args) {
    const { code, output } = await this.#git(folder, ...args);
    return code === 0 ? output.trim() : null;
  }

  /** id: общий каталог git, одинаковый у всех worktree проекта. */
  async #repo(repo) {
    const wanted = path.resolve(repo.replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.statSync(wanted, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Нет папки ${wanted}`);
    const folder = fs.realpathSync(wanted);
    if (!folder.startsWith(`${this.#base}${path.sep}`)) throw new Error(`Команды выполняю только внутри ${this.#base}`);
    const id = await this.#read(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    if (id === null) throw new Error(`${folder} не репозиторий git`);
    return { folder, id };
  }

  async #names(folder) {
    const [head, tags] = await Promise.all([
      this.#read(folder, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'),
      this.#read(folder, 'tag', '--list'),
    ]);
    return { defaultBranches: ['main', 'master', ...(head ? [head.replace(/^origin\//, '')] : [])], tags: tags?.split('\n') ?? [] };
  }

  /** Разрешается именно показанный коммит: ветка может уйти вперёд, пока владелец думает. */
  async #pin(folder, { argv, needs, push }) {
    if (needs.includes('merge')) return this.#pinMerge(folder, { argv, needs, push });
    if (push.length === 0) return { argv, needs, push };
    const pinned = await Promise.all(push.map(async (ref) => {
      const object = ref.dst.startsWith('refs/tags/') ? ref.src : `${ref.src}^{commit}`;
      const sha = await this.#read(folder, 'rev-parse', '--verify', '--quiet', object);
      if (sha === null) throw new Error(`Нет такой ветки или тега: ${ref.src}`);
      return { ...ref, sha, title: await this.#read(folder, 'log', '-1', '--format=%s', sha) };
    }));
    const refs = pinned.map(({ sha, dst, force }) => `${force ? '+' : ''}${sha}:${dst}`);
    return { argv: ['git', 'push', '--atomic', 'origin', ...refs], needs, push: pinned };
  }

  async #pinMerge(folder, { argv, needs, push }) {
    const number = argv.slice(3).find((word) => !word.startsWith('-'));
    const { code, output } = await execute(['gh', 'pr', 'view', number, '--json', 'title,headRefOid,baseRefName'], {
      cwd: folder, timeoutMs: GIT_TIMEOUT_MS, signal: this.#stop.signal,
    });
    if (code !== 0) throw new Error(`Не смог прочитать PR ${number}: ${output.trim()}`);
    const { title, headRefOid: sha, baseRefName: base } = JSON.parse(output);
    return { argv: [...argv, '--match-head-commit', sha], needs, push, pr: { title, sha, base } };
  }

  async #commandQuestion(task, folder, command, { push, pr }) {
    const origin = push.length > 0 ? await this.#read(folder, 'remote', 'get-url', '--push', 'origin') : null;
    const changes = push.map(({ dst, sha, title, force }) => `${force ? '⚠️ с перезаписью ' : ''}${dst} ← ${sha.slice(0, 8)} «${title}»`);
    if (pr) changes.push(`PR «${pr.title}» → ${pr.base}, коммит ${pr.sha.slice(0, 8)}`);
    return [`🔐 Выполнить на Mac? Задача «${task.title}»`, command, changes.join('\n'), [`Папка: ${folder}`, origin && `Сервер: ${origin}`].filter(Boolean).join('\n')]
      .filter(Boolean).join('\n\n');
  }
}

function commandOptions({ argv, needs }) {
  if (needs.every((action) => EASY.includes(action))) return [ONCE, TASK, REJECT];
  if (argv !== null && needs.length === 1 && needs[0] === 'ask') return [ONCE, ALWAYS, REJECT];
  return [ONCE, REJECT];
}
