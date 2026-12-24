import { ACTIONS } from './host.js';

const text = (description) => ({ type: 'string', description });
const number = (description) => ({ type: 'number', description });
const flag = (description) => ({ type: 'boolean', description });

const TOOLS = {
  main: ({ tasks, host, reports, mailbox }) => [
    tool('task_create', 'Создать задачу и отдать её отдельному ведущему. Возвращается сразу, работа идёт в фоне.', {
      title: text('Короткое название'),
      cwd: text('Папка проекта, например ~/work/personal/afm'),
      instructions: text('Задание словами владельца и всё, о чём с ним договорились'),
    }, (args) => `Создана задача ${tasks.create(args).id}, ведущий начинает.`),
    tool('task_list', 'Задачи и их прогресс. Ведущих не отвлекает.', {}, () => describe(tasks.list())),
    tool('task_message', 'Передать ведущему слова владельца, дословно.', {
      task: text('id задачи'), text: text('Слова владельца без пересказа'),
    }, (args) => { tasks.message(args.task, args.text); return 'Передано ведущему.'; }),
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
    }, (args) => mailbox.send(args.text)),
    tool('agree', 'Предложить владельцу договорённость: что делать на Mac без вопросов. Действует, только когда он нажмёт «Да».', {
      task: text('id задачи. Пустая строка: договорённость постоянная'),
      repo: text('Папка проекта'),
      actions: text(`Действия через запятую. ${Object.entries(ACTIONS).map(([key, label]) => `${key}: ${label}`).join('; ')}`),
    }, (args) => host.propose(args.task === '' ? null : tasks.byId(args.task), args.repo, args.actions.split(',').map((action) => action.trim()).filter(Boolean))),
    tool('agreements', 'Действующие договорённости.', {}, () => host.agreements()),
    tool('disagree', 'Отменить договорённость, если владелец передумал.', { id: text('id из agreements') },
      (args) => { host.cancelAgreement(args.id); return 'Отменено.'; }),
  ],
  leader: ({ tasks, host, watcher }) => [
    tool('clodik_send', 'Написать clodik. Если он занят, текст дописывается в текущую работу. Ответ придёт отдельной репликой.', {
      text: text('Поручение или ответ'),
    }, (args, task) => tasks.sendClodik(task, args.text)),
    tool('clodik_interrupt', 'Прервать текущую работу clodik.', {},
      (args, task) => { tasks.interruptClodik(task); return 'Прерываю.'; }),
    tool('host_run', 'Выполнить команду на Mac владельца. Безопасное выполняется сразу, на остальное владелец ответит кнопкой. Вывод придёт отдельной репликой.', {
      repo: text('Папка репозитория, полный путь'),
      command: text('Команда clodik без изменений'),
    }, (args, task) => host.run(task, args)),
    tool('run_start', 'Запустить ран afm на Mac. Плагин сам следит за ним и пришлёт реплику, когда нужно решение или ран закончился.', {
      project: text('id проекта из ~/.afm/serve.yaml, его называет clodik'),
      flow: text('Файл из .afm/flows проекта. Пустая строка, если нужен pipeline'),
      pipeline: text('id пайплайна из ~/.afm/serve.yaml. Пустая строка, если нужен flow'),
      task: text('Задание для рана словами clodik. Пустая строка, если не нужно'),
      worktree: text('Имя отдельного worktree. Пустая строка: как настроено в проекте'),
    }, ({ task: goal, ...args }, task) => watcher.startRun(task, { ...args, text: goal })),
    tool('run_watch', 'Следить за раном afm, который уже идёт.', { run: text('id рана') },
      (args, task) => watcher.watchRun(task, args.run)),
    tool('run_decide', 'Ответить рану, который ждёт решения. Само решение принимает clodik.', {
      run: text('id рана'), action: text('action из реплики о ране'),
      decision: text('reply: ответ на вопрос, approve: одобрить план, revise: вернуть план с замечаниями, retry: повторить упавшую стадию'),
      text: text('Ответ или замечания clodik дословно. Пустая строка для approve и retry'),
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
      text: text('Вопрос своими словами. Последнее сообщение clodik приложится само, дословно'),
    }, (args, task) => { tasks.askOwner(task, args.text); return 'Вопрос отправлен.'; }),
    tool('task_finish', 'Закончить задачу: clodik закрывается, владелец получает итог.', {
      ok: flag('Задача выполнена'), result: text('Итог: что сделано, как проверено, что осталось владельцу'),
    }, async (args, task) => { await tasks.finish(task, args); return 'Задача закрыта.'; }),
  ].map((definition) => forLeader(tasks, definition)),
};

/** Инструменты роли. Чужую задачу ведущий назвать не может: его задача определяется по сессии. */
export function toolsFor(role, services) {
  return TOOLS[role](services);
}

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

function forLeader(tasks, definition) {
  return {
    ...definition,
    execute: async (args, exec) => definition.execute(args, exec, tasks.ofLeader(exec.agent.session.id)),
  };
}

export function describe(list) {
  if (list.length === 0) return 'Задач пока нет.';
  return list.map(describeTask).join('\n\n');
}

export const describeTask = ({ id, title, status, progress }) => `«${title}» (${id}, ${STATUS[status]})\n${progress}`;

const STATUS = { active: 'идёт', done: 'закончена', failed: 'не удалась', stopped: 'остановлена' };
