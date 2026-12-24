import { ACTIONS } from './host.js';

const text = (description) => ({ type: 'string', description });
const flag = (description) => ({ type: 'boolean', description });

const TOOLS = {
  main: (tasks, host) => [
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
      (args) => { tasks.stop(args.task); return 'Задача остановлена.'; }),
    tool('agree', 'Предложить владельцу договорённость: что делать на Mac без вопросов. Действует, только когда он нажмёт «Да».', {
      task: text('id задачи. Пустая строка: договорённость постоянная'),
      repo: text('Папка проекта'),
      actions: text(`Действия через запятую. ${Object.entries(ACTIONS).map(([key, label]) => `${key}: ${label}`).join('; ')}`),
    }, (args) => host.propose(args.task === '' ? null : tasks.byId(args.task), args.repo, args.actions.split(',').map((action) => action.trim()).filter(Boolean))),
    tool('agreements', 'Действующие договорённости.', {}, () => host.agreements()),
    tool('disagree', 'Отменить договорённость, если владелец передумал.', { id: text('id из agreements') },
      (args) => { host.cancelAgreement(args.id); return 'Отменено.'; }),
  ],
  leader: (tasks, host) => [
    tool('clodik_send', 'Написать clodik. Если он занят, текст дописывается в текущую работу. Ответ придёт отдельной репликой.', {
      text: text('Поручение или ответ'),
    }, (args, task) => tasks.sendClodik(task, args.text)),
    tool('clodik_interrupt', 'Прервать текущую работу clodik.', {},
      (args, task) => { tasks.interruptClodik(task); return 'Прерываю.'; }),
    tool('host_run', 'Выполнить команду на Mac владельца. Безопасное выполняется сразу, на остальное владелец ответит кнопкой. Вывод придёт отдельной репликой.', {
      repo: text('Папка репозитория, полный путь'),
      command: text('Команда clodik без изменений'),
    }, (args, task) => host.run(task, args)),
    tool('progress', 'Переписать файл прогресса целиком. Владелец видит его, спрашивая «как дела».', {
      text: text('Строки «Состояние», «Сейчас», «Сделано», «Проблемы», «Жду от владельца»'),
    }, (args, task) => { tasks.progress(task, args.text); return 'Записано.'; }),
    tool('ask_owner', 'Задать вопрос владельцу. Ответ придёт отдельной репликой.', {
      text: text('Вопрос'),
      quote_clodik: flag('Приложить последнее сообщение clodik дословно. Обязательно, если вопрос задал он'),
    }, (args, task) => { tasks.askOwner(task, { text: args.text, quoteClodik: args.quote_clodik }); return 'Вопрос отправлен.'; }),
    tool('task_finish', 'Закончить задачу: clodik закрывается, владелец получает итог.', {
      ok: flag('Задача выполнена'), result: text('Итог: что сделано, как проверено, что осталось владельцу'),
    }, async (args, task) => { await tasks.finish(task, args); return 'Задача закрыта.'; }),
  ].map((definition) => forLeader(tasks, definition)),
};

/** Инструменты роли. Чужую задачу ведущий назвать не может: его задача определяется по сессии. */
export function toolsFor(role, tasks, host) {
  return TOOLS[role](tasks, host);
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
  return list.map(({ id, title, status, progress }) => `«${title}» (${id}, ${STATUS[status]})\n${progress}`).join('\n\n');
}

const STATUS = { active: 'идёт', done: 'закончена', failed: 'не удалась', stopped: 'остановлена' };
