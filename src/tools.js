import { ACTIONS } from './host.js';
import { agentName } from './tasks.js';

const text = (description) => ({ type: 'string', description });
const number = (description) => ({ type: 'number', description });
const flag = (description) => ({ type: 'boolean', description });

const TOOLS = {
  main: ({ tasks, host, reports, mailbox, memory, dream, sendFile }) => [
    tool('task_create', 'Создать задачу и отдать её отдельному агенту. Возвращается сразу, работа идёт в фоне.', {
      title: text('Короткое название'),
      cwd: text('Папка проекта, например ~/work/personal/afm'),
      instructions: text('Задание словами владельца и всё, о чём с ним договорились'),
      worker: text('codex: обычно. clodik: только если владелец начал с /clodik или сам назвал Claude, Клода или clodik'),
    }, (args) => {
      const task = tasks.create(args);
      const neighbours = tasks.agents().filter(({ id, cwd }) => id !== task.id && cwd === task.cwd);
      const warning = neighbours.length > 0 ? ` Осторожно, в этой же папке уже работает ${neighbours.map(agentName).join(', ')}: скажи об этом владельцу.` : '';
      return `Создана задача ${task.id}. Работает ${agentName(task)}, написать ему прямо: /${task.number} текст.${warning}`;
    }),
    tool('task_list', 'Задачи, кто их делает и прогресс. Агентов не отвлекает.', {}, () => describe(tasks.list())),
    tool('task_message', 'Передать агенту задачи слова владельца, дословно.', {
      task: text('id задачи'), text: text('Слова владельца без пересказа'),
    }, (args) => { tasks.message(args.task, args.text); return 'Передано.'; }),
    tool('task_stop', 'Прекратить задачу. Только по просьбе владельца.', { task: text('id задачи') },
      (args) => {
        const left = tasks.stop(args.task);
        return left.length > 0 ? `Задача остановлена, но это продолжает идти без присмотра: ${left.join('; ')}` : 'Задача остановлена.';
      }),
    tool('report_every', 'Присылать владельцу отчёт о задаче по таймеру. Работает без тебя.', {
      task: text('id задачи'), minutes: number('Раз в сколько минут. 0 выключает'),
    }, (args) => reports.set(tasks.byId(args.task), args.minutes)),
    tool('claude_send', 'Передать сообщение Claude, с которым владелец работает в терминале. Это не clodik и не задача. Ответ придёт владельцу отдельным сообщением.', {
      text: text('Слова владельца без пересказа'),
    }, (args) => { mailbox.relay('помощник, передаёт слова владельца', args.text); return mailbox.listening ? 'Передано.' : 'Положено в ящик, сейчас Claude не слушает.'; }),
    fileTool(sendFile),
    tool('agree', 'Предложить владельцу договорённость: что делать на Mac без вопросов. Действует, только когда он нажмёт «Да».', {
      task: text('id задачи. Пустая строка: договорённость постоянная'),
      repo: text('Папка проекта'),
      actions: text(`Действия через запятую. ${Object.entries(ACTIONS).map(([key, label]) => `${key}: ${label}`).join('; ')}`),
    }, (args) => host.propose(args.task === '' ? null : tasks.byId(args.task), args.repo, args.actions.split(',').map((action) => action.trim()).filter(Boolean))),
    tool('remember', 'Записать факт в постоянную память. Только по просьбе владельца или с его согласия.', {
      fact: text('Один факт, понятный без этого разговора: о чём он и к какому проекту относится'),
    }, (args) => memory.remember(args.fact)),
    tool('forget', 'Удалить запись из постоянной памяти по просьбе владельца.', { id: text('Номер или имя записи') }, (args) => memory.forget(args.id)),
    tool('recall', 'Найти в записях о прошлых разговорах: что решили, что не закончили, что полезного узнали. Записи делает ночной разбор.', {
      query: text('Слова для поиска. Пустая строка: последние записи, сначала незаконченные'),
    }, (args) => dream.recall(args.query)),
    tool('note_done', 'Закрыть незаконченное из recall, чтобы о нём не напоминать. Только когда владелец сказал, что оно сделано или не нужно.', {
      id: text('Номер записи из recall'),
    }, (args) => dream.finish(args.id)),
    tool('agreements', 'Действующие договорённости.', {}, () => host.agreements()),
    tool('disagree', 'Отменить договорённость, если владелец передумал.', { id: text('id из agreements') },
      (args) => { host.cancelAgreement(args.id); return 'Отменено.'; }),
  ],
  leader: ({ tasks, ...services }) => [
    tool('clodik_send', 'Написать clodik. Если он занят, текст дописывается в текущую работу. Ответ придёт отдельной репликой.', {
      text: text('Поручение или ответ'),
    }, (args, task) => tasks.sendClodik(task, args.text)),
    tool('clodik_interrupt', 'Прервать текущую работу clodik.', {},
      (args, task) => { tasks.interruptClodik(task); return 'Прерываю.'; }),
    ...common({ tasks, ...services }),
  ].map((definition) => forLeader(tasks, definition)),
  codex: (services) => common(services).map((definition) => forLeader(services.tasks, definition)),
};

/** Инструменты того, кто ведёт задачу: Codex или ведущий вместе с clodik. */
function common({ tasks, host, watcher, sendFile }) {
  return [
    tool('host_run', 'Выполнить команду на Mac владельца. Безопасное выполняется сразу, на остальное владелец ответит кнопкой. Вывод придёт отдельной репликой.', {
      repo: text('Папка репозитория, полный путь'),
      command: text('Одна простая команда без &&, | и >: только такую владелец может разрешить навсегда. Ответ gh сокращай через --jq. От clodik передавай без изменений'),
    }, (args, task) => host.run(task, args)),
    tool('run_start', 'Запустить ран afm на Mac. Плагин сам следит за ним и пришлёт реплику, когда нужно решение или ран закончился.', {
      project: text('id проекта из ~/.afm/serve.yaml'),
      flow: text('Файл из .afm/flows проекта. Пустая строка, если нужен pipeline'),
      pipeline: text('id пайплайна из ~/.afm/serve.yaml. Пустая строка, если нужен flow'),
      task: text('Задание для рана. Пустая строка, если не нужно'),
      worktree: text('Имя отдельного worktree. Пустая строка: как настроено в проекте'),
    }, ({ task: goal, ...args }, task) => watcher.startRun(task, { ...args, text: goal })),
    tool('run_watch', 'Следить за раном afm, который уже идёт.', { run: text('id рана') },
      (args, task) => watcher.watchRun(task, args.run)),
    tool('run_decide', 'Ответить рану, который ждёт решения.', {
      run: text('id рана'), action: text('action из реплики о ране'),
      decision: text('reply: ответ на вопрос, approve: одобрить план, revise: вернуть план с замечаниями, retry: повторить упавшую стадию'),
      text: text('Ответ или замечания. Пустая строка для approve и retry'),
    }, (args, task) => watcher.decide(task, args)),
    tool('run_stop', 'Остановить ран, который запустила эта задача.', { run: text('id рана') },
      (args, task) => watcher.stopRun(task, args.run)),
    tool('ci_watch', 'Следить за проверками GitHub для коммита после push. Итог и лог упавшей проверки придут отдельной репликой.', {
      repo: text('Папка репозитория, полный путь'), commit: text('Коммит или ветка, которую запушили'),
    }, (args, task) => watcher.watchCi(task, args)),
    tool('unwatch', 'Перестать следить за раном или CI. Сами они продолжают идти. Незапущенная заявка на ран снимается.', { id: text('id наблюдения') },
      (args, task) => watcher.unwatch(task, args.id)),
    tool('progress', 'Переписать файл прогресса целиком. Владелец видит его, спрашивая «как дела».', {
      text: text('Строки «Состояние», «Сейчас», «Сделано», «Проблемы», «Жду от владельца»'),
    }, (args, task) => { tasks.progress(task, args.text); return 'Записано.'; }),
    tool('ask_owner', 'Задать вопрос владельцу. Ответ придёт отдельной репликой.', {
      text: text('Вопрос своими словами, так, чтобы он был понятен без контекста'),
    }, (args, task) => { tasks.askOwner(task, args.text); return 'Вопрос отправлен.'; }),
    fileTool(sendFile),
    tool('task_finish', 'Закончить задачу: фоновая работа останавливается, владелец получает итог.', {
      ok: flag('Задача выполнена'), result: text('Итог: что сделано, как проверено, что осталось владельцу'),
    }, async (args, task) => { await tasks.finish(task, args); return 'Задача закрыта.'; }),
  ];
}

/** Инструменты роли. Чужую задачу ведущий назвать не может: его задача определяется по сессии. */
export function toolsFor(role, services) {
  return TOOLS[role](services);
}

const fileTool = (sendFile) => tool('send_file', 'Отправить владельцу файл в Telegram: картинку, видео, документ, архив. До 50 МБ. Каждый файл отдельным вызовом.', {
  file: text('Полный путь файла на Mac'),
  caption: text('Подпись: что в файле. Пустая строка, если не нужна'),
  as_file: flag('true: картинку или видео прислать документом, без сжатия. Обычно false'),
}, sendFile);

function tool(name, description, properties, run) {
  const required = Object.keys(properties);
  return {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec, task) {
      const missing = required.filter((key) => typeof args[key] !== properties[key].type);
      if (missing.length > 0) throw new Error(`Не хватает параметров: ${missing.join(', ')}`);
      return run(args, task);
    },
  };
}

/** Файл может отправить и подагент, остальным распоряжается только тот, кто ведёт задачу. */
function forLeader(tasks, definition) {
  const taskOf = (sessionId) => (definition.name === 'send_file' ? tasks.ofWorker(sessionId) : tasks.ofLeader(sessionId));
  return {
    ...definition,
    execute: async (args, exec) => definition.execute(args, exec, taskOf(exec.agent.session.id)),
  };
}

export function describe(list, empty = 'Задач пока нет.') {
  if (list.length === 0) return empty;
  return list.map(describeTask).join('\n\n');
}

export const describeTask = (task) => `${agentName(task)} (${task.id}, ${STATUS[task.status]})\n${task.progress}`;

/** Кто сейчас работает, для Claude в терминале. */
export const listForClaude = (agents) => agents.map((task) => [agentName(task), task.cwd, task.progress].filter(Boolean).join('\n')).join('\n\n') || 'Сейчас никто не работает.';

/** Ответ на /agents. claude: слушает ли Claude из терминала. */
export function describeAgents(agents, claude) {
  const lines = agents.map((task) => {
    const extra = [task.helpers > 0 && `подагентов: ${task.helpers}`, task.commands > 0 && `фоновых команд: ${task.commands}`].filter(Boolean).join(', ');
    return [`${agentName(task)}${extra && ` (${extra})`}`, task.progress, `Написать: /${task.number} текст`].filter(Boolean).join('\n');
  });
  if (lines.length === 0) lines.push('Сейчас никто не работает.');
  lines.push(`💬 Claude в терминале ${claude ? 'слушает' : 'не слушает'}. Написать: /claude текст`);
  return lines.join('\n\n');
}

const BUTTON_TITLE_LIMIT = 30;

/** Кнопки «Стоп» под списком агентов, по одной на каждого. Нажатие разбирает ChatBridge. */
export const stopButtons = (agents) => agents.map(({ number, title }) => {
  const short = title.length > BUTTON_TITLE_LIMIT ? `${title.slice(0, BUTTON_TITLE_LIMIT)}…` : title;
  return { label: `⏹ Стоп №${number} ${short}`, data: `stop:${number}` };
});

const STATUS = { active: 'идёт', done: 'закончена', failed: 'не удалась', stopped: 'остановлена' };
