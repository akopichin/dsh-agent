import { randomUUID } from 'node:crypto';

import { AfmRefusal } from './afm-serve.js';
import { redact } from './host-process.js';

const POLL_MS = 30_000;
const LOST_AFTER_MS = 5 * 60_000;
const NO_CI_AFTER_MS = 5 * 60_000;
// Дольше всего afm останавливает ран 110 секунд.
const STOP_TIMEOUT_MS = 130_000;
const LOG_TAIL = 3000;
const GOOD_CI = ['success', 'skipped', 'neutral'];

/** Что ран ждёт. Остальные виды показываются как есть. */
const ACTIONS = { question: 'вопрос', approval: 'ждёт одобрения плана', failed: 'стадия упала', budget_hold: 'упёрлась в бюджет' };
const ENDS = { finished: '✅ закончен', failed: '❌ не удался', interrupted: '⏹ остановлен', process_exited: '⚠️ процесс afm погиб посреди работы', launch_failed: '❌ не запустился' };

/**
 * Следит за ранами afm и CI без модели и будит ведущего, только когда что-то случилось.
 * Наблюдение ({ kind, data }) лежит в базе и переживает перезапуск DSH.
 * data рана: start (параметры запуска), instance, run, shown (показанные ведущему действия), line (строка для отчёта).
 * data CI: folder, commit, since, completed.
 * Общие для обоих: lostAt и lostTold, пока нет связи.
 */
export class Watcher {
  #store;
  #serve;
  #run;
  #folder;
  #notifyLeader;
  #log;
  #now;
  #pollMs;
  #timer = null;
  #ticking = null;

  /** run(argv, папка) выполняет git и gh, возвращает { code, output }. folder(repo) проверяет папку и отдаёт полный путь. */
  constructor({ store, serve, run, folder, notifyLeader, log = () => {}, now = Date.now, pollMs = POLL_MS }) {
    this.#store = store;
    this.#serve = serve;
    this.#run = run;
    this.#folder = folder;
    this.#notifyLeader = notifyLeader;
    this.#log = log;
    this.#now = now;
    this.#pollMs = pollMs;
  }

  start() {
    const tick = () => this.tick().catch((error) => this.#log(`слежение: ${error.message}`));
    this.#timer = setInterval(tick, this.#pollMs);
    tick();
  }

  async close() {
    clearInterval(this.#timer);
    await this.#ticking?.catch(() => {});
  }

  /** Ведущему есть чего ждать. Ран, который сам ждёт решения, сюда не входит. */
  busy(taskId) {
    return this.#of(taskId).some(({ data }) => !data.shown?.length);
  }

  /** Строки о ранах и CI задачи для отчёта. */
  lines(taskId) {
    return this.#of(taskId).map(({ data }) => data.line);
  }

  taskEnded(taskId) {
    for (const { id } of this.#of(taskId)) this.#store.closeWatch(id);
  }

  async startRun(task, { project, flow, pipeline, text, worktree }) {
    if (this.#store.paused) throw new Error('Владелец остановил новые поручения командой /stop');
    if ((flow === '') === (pipeline === '')) throw new Error('Нужен либо flow, либо pipeline, второе оставь пустым');
    const given = Object.entries({ flow, pipeline, task: text, worktree }).filter(([, value]) => value !== '');
    const start = { request_id: `dsh-agent-${randomUUID()}`, project, mode: 'dashboard', ...Object.fromEntries(given) };
    // До вызова: после сбоя он повторится с тем же номером, и второго рана afm не создаст.
    const watch = this.#store.addWatch(task.id, 'run', { start, shown: [], line: `Ран ${flow || pipeline}: запускается` });
    try {
      await this.#launch(watch);
      return 'Ран запускается. О падениях, вопросах и конце придёт отдельная реплика, ждать не нужно.';
    } catch (error) {
      if (error instanceof AfmRefusal) {
        this.#store.closeWatch(watch.id);
        throw error;
      }
      return `${error.message}. Заявка записана, ран запустится, как только появится связь. Второй раз не запускай.`;
    }
  }

  async watchRun(task, run) {
    if (this.#of(task.id).some(({ data }) => data.run === run)) return 'За этим раном я уже слежу.';
    if (!rowOf(await this.#rows(), { run })) throw new Error(`afm не знает рана ${run}`);
    this.#store.addWatch(task.id, 'run', { run, shown: [], line: `Ран ${run}` });
    return 'Слежу. О падениях, вопросах и конце придёт отдельная реплика.';
  }

  /** Ответ рану. Фазу, вопрос и ревизию плана берёт из текущего состояния, а не у модели. */
  async decide(task, { run, action: actionId, decision, text }) {
    const { id } = this.#own(task, run);
    const status = await this.#serve.tool('afm_run_status', { run_id: run });
    const action = status.pending_actions.find((pending) => pending.id === actionId);
    if (!action) throw new Error('Ран этого уже не ждёт');
    const shown = this.#store.watch(id).data.shown;
    if (!shown.includes(keyOf(action))) throw new Error('План с тех пор изменился. Новая версия придёт отдельной репликой');
    if (!action.allowed_actions.includes(decision)) throw new Error(`Здесь можно только: ${action.allowed_actions.join(', ')}`);
    const target = { run_id: run, stage_id: action.stage_id };
    if (decision === 'reply') {
      await this.#serve.tool('afm_interaction_reply', { ...target, phase: action.phase, question_id: action.question_id, answer: text, from_options: action.options?.includes(text) ?? false });
    } else if (['approve', 'revise', 'retry'].includes(decision)) {
      const extra = { approve: { expected_revision: action.revision }, revise: { feedback: text }, retry: {} }[decision];
      await this.#serve.tool('afm_stage_decide', { ...target, decision, ...extra });
    } else {
      throw new Error(`${decision} делает владелец в панели AFM`);
    }
    // Та же стадия может упасть ещё раз: об этом нужно сообщить снова.
    this.#store.updateWatch(id, { shown: this.#store.watch(id).data.shown.filter((key) => key !== keyOf(action)) });
    return 'Ран принял ответ и продолжает.';
  }

  /** Чужой ран не останавливает, а только перестаёт за ним следить. */
  async stopRun(task, run) {
    const { id, data } = this.#own(task, run);
    if (!data.start) {
      this.#store.closeWatch(id);
      return 'Больше не слежу. Сам ран продолжает идти: его запустил не ты.';
    }
    await this.#serve.tool('afm_run_cancel', { run_id: run }, { timeoutMs: STOP_TIMEOUT_MS });
    return 'Ран остановлен.';
  }

  async watchCi(task, { repo, commit }) {
    const folder = await this.#folder(repo);
    const { code, output } = await this.#run(['git', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{commit}`], folder);
    if (code !== 0) throw new Error(`Нет коммита ${commit} в ${repo}`);
    const sha = output.trim();
    if (this.#of(task.id).some(({ data }) => data.commit === sha)) return 'За CI этого коммита я уже слежу.';
    this.#store.addWatch(task.id, 'ci', { folder, commit: sha, since: this.#now(), line: `CI ${sha.slice(0, 8)}: жду начала` });
    return 'Слежу за CI. Итог придёт отдельной репликой.';
  }

  /** Одна проверка всех наблюдений. Следующая не начнётся, пока идёт эта. */
  tick() {
    this.#ticking ??= this.#tick().finally(() => { this.#ticking = null; });
    return this.#ticking;
  }

  async #tick() {
    const watches = this.#store.watches();
    const rows = watches.some(({ kind }) => kind === 'run') ? this.#rows() : null;
    // Ошибку покажет каждое наблюдение, без этой строки она уронила бы DSH раньше.
    rows?.catch(() => {});
    await Promise.all(watches.map(async (watch) => {
      try {
        await (watch.kind === 'run' ? this.#checkRun(watch, rows) : this.#checkCi(watch));
        if (watch.data.lostAt) this.#store.updateWatch(watch.id, { lostAt: null, lostTold: false });
      } catch (error) {
        this.#lost(watch, error);
      }
    }));
  }

  /** Короткий обрыв связи ведущему не интересен. */
  #lost({ id, data }, error) {
    if (data.start && !data.instance && error instanceof AfmRefusal) {
      this.#end(id, `[ран не запустился]\n\n${error.message}`);
      return;
    }
    const lostAt = data.lostAt ?? this.#now();
    const tell = !data.lostTold && this.#now() - lostAt >= LOST_AFTER_MS;
    if (tell) this.#tell(id, `[нет связи уже 5 минут]\n\n${data.line}\n\n${error.message}\n\nСлежу дальше, при появлении связи продолжу сам.`);
    this.#store.updateWatch(id, { lostAt, lostTold: data.lostTold || tell });
  }

  async #launch({ id, data }) {
    const { instance_id: instance } = await this.#serve.tool('afm_run_start', data.start);
    this.#store.updateWatch(id, { instance });
    return instance;
  }

  async #checkRun(watch, rows) {
    const { id, data } = watch;
    if (data.start && !data.instance) {
      await this.#launch(watch);
      return;
    }
    const row = rowOf(await rows, data);
    if (!row) throw new Error('afm больше не показывает этот ран');
    const run = row.run_id ?? data.run;
    if (run && run !== data.run) this.#store.updateWatch(id, { run });
    const end = row.outcome ?? (row.launch?.state === 'failed' ? 'launch_failed' : null);
    if (end) {
      this.#end(id, `[ран ${ENDS[end] ?? end}]\n\n${run ?? data.line}${folderOf(row)}`);
      // Законченный ран держит процесс и место в очереди afm.
      if (end === 'finished' && data.start && row.actions?.includes('release')) await this.#serve.tool('afm_run_release', { run_id: run }).catch((error) => this.#log(`ран ${run} не отпущен: ${error.message}`));
      return;
    }
    if (row.launch?.state === 'starting' || row.launch?.state === 'accepted') return;
    this.#showStatus(id, row, await this.#serve.tool('afm_run_status', { run_id: run }));
  }

  #showStatus(id, row, status) {
    const shown = this.#store.watch(id).data.shown;
    const fresh = status.pending_actions.filter((action) => !shown.includes(keyOf(action)));
    if (fresh.length > 0) this.#tell(id, `[ран ${status.run_id} ждёт решения]\n\n${fresh.map(describe).join('\n\n')}${folderOf(row)}`);
    const { stages, active_stages: active } = status;
    const waits = status.pending_actions.map(({ type, stage_id: stage }) => `${stage ?? 'ран'}: ${ACTIONS[type] ?? type}`);
    const parts = [`готово ${stages.filter((stage) => stage.status === 'done').length} из ${stages.length}`, active.length > 0 && `сейчас ${active.join(', ')}`, ...waits];
    this.#store.updateWatch(id, { shown: status.pending_actions.map(keyOf), line: `Ран ${status.flow_name}: ${parts.filter(Boolean).join(', ')}` });
  }

  async #checkCi({ id, data: { folder, commit, since, completed } }) {
    const { code, output } = await this.#run(['gh', 'run', 'list', '--commit', commit, '--limit', '50', '--json', 'databaseId,name,status,conclusion,url'], folder);
    if (code !== 0) throw new Error(`gh: ${output.trim()}`);
    const runs = JSON.parse(output);
    const short = commit.slice(0, 8);
    if (runs.length === 0) {
      if (this.#now() - since >= NO_CI_AFTER_MS) this.#end(id, `[CI ${short}: за 5 минут ни одна проверка не началась]`);
      return;
    }
    const done = runs.filter(({ status }) => status === 'completed');
    this.#store.updateWatch(id, { completed: done.length === runs.length ? runs.length : null, line: `CI ${short}: готово ${done.length} из ${runs.length}` });
    // Проверка, которая запускается после другой, появляется в списке не сразу.
    if (done.length < runs.length || completed !== runs.length) return;
    const failed = runs.filter(({ conclusion }) => !GOOD_CI.includes(conclusion));
    if (failed.length === 0) {
      this.#end(id, `[CI ${short}: ✅ прошли все проверки, ${runs.length}]`);
      return;
    }
    const logs = await Promise.all(failed.map(async ({ databaseId, name, conclusion, url }) => {
      const log = await this.#run(['gh', 'run', 'view', String(databaseId), '--log-failed'], folder);
      return `${name}: ${conclusion}\n${url}\n\n${redact(log.output).slice(-LOG_TAIL)}`;
    }));
    this.#end(id, `[CI ${short}: ❌ не прошли ${failed.length} из ${runs.length}]\n\n${logs.join('\n\n')}`);
  }

  async #rows() {
    return (await this.#serve.tool('afm_runs_list')).runs;
  }

  #of(taskId) {
    return this.#store.watches().filter(({ task }) => task === taskId);
  }

  #own(task, run) {
    const watch = this.#of(task.id).find(({ data }) => data.run === run);
    if (!watch) throw new Error(`За раном ${run} эта задача не следит`);
    return watch;
  }

  /** Пока шла проверка, задачу могли закрыть. */
  #tell(id, text) {
    const { state, task } = this.#store.watch(id);
    if (state === 'active') this.#notifyLeader(this.#store.task(task), text);
  }

  /** Сначала реплика: сбой между строками её повторит, но не потеряет. */
  #end(id, text) {
    this.#tell(id, text);
    this.#store.closeWatch(id);
  }
}

/** Новая версия плана это новое действие. */
const keyOf = ({ id, revision = '' }) => `${id}@${revision}`;

const folderOf = ({ project_root: root, run_id: run }) => (root && run ? `\n\nФайлы: ${root}/.afm/runs/${run}` : '');

/** Один ран мог продолжить новый процесс: живой важнее. */
function rowOf(rows, { run, instance }) {
  const same = run ? rows.filter((row) => row.run_id === run) : rows.filter((row) => row.instance_id === instance);
  return same.find(({ liveness }) => liveness === 'active') ?? same.at(-1);
}

function describe({ id, type, stage_id: stage, question, options, reason, allowed_actions: allowed }) {
  return [
    `${stage ?? 'ран'}: ${ACTIONS[type] ?? type}${reason ? ` (${reason})` : ''}`,
    question,
    options?.length > 0 && `Варианты: ${options.join(' | ')}`,
    `action: ${id}, можно: ${allowed.join(', ') || 'только владелец в панели AFM'}`,
  ].filter(Boolean).join('\n');
}
