const KEEP = 20;
const TITLE_LIMIT = 300;
const OUTPUT_LIMIT = 800;

const files = (patch) => [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(([, file]) => file).join(', ');

/** Инструмент → строка для владельца. Остальные показываются под своим именем. */
const TITLES = {
  bash: ({ command }) => `$ ${command}`,
  read: (args) => `Читает ${args.file_path}`,
  read_image: (args) => `Смотрит ${args.file_path}`,
  write: (args) => `Пишет ${args.file_path}`,
  edit: (args) => `Меняет ${args.file_path}`,
  apply_patch: ({ input }) => `Меняет ${files(input)}`,
  grep: ({ pattern }) => `Ищет ${pattern}`,
  glob: ({ pattern }) => `Ищет файлы ${pattern}`,
  subagent: ({ description }) => `Подагент: ${description}`,
  web_search: () => 'Ищет в интернете',
  web_fetch: ({ url }) => `Открывает ${url ?? 'страницу'}`,
  host_run: ({ command }) => `На Mac: ${command}`,
  ask_owner: ({ text }) => `Спрашивает тебя: ${text}`,
  clodik_send: ({ text }) => `Пишет clodik: ${text}`,
};
/** Записи для себя, рядом с ними уже виден сам прогресс. */
const HIDDEN = new Set(['progress', 'todo_write']);

const cut = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);
const textOf = ({ content }) => content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n').trim();

/** Что агент делал в последнее время. Собирается из событий его разговора, модель не участвует. */
export class Activity {
  /** id задачи → { running, seq, actions }. */
  #tasks = new Map();

  record(taskId, { type, seq, time, data }) {
    const task = this.#task(taskId);
    // При переподключении DSH присылает уже виденное ещё раз.
    if (seq <= task.seq) return;
    task.seq = seq ?? task.seq;
    if (type === 'turn/start') task.running = true;
    else if (type === 'turn/end') task.running = false;
    else if (type === 'tool/call' && !HIDDEN.has(data.name)) add(task, { id: data.callId, at: time, title: titleOf(data), output: '', state: 'running' });
    else if (type === 'tool/result') finish(task, data.message);
    else if (type === 'assistant/message' && textOf(data.message)) add(task, { id: `text-${seq}`, at: time, title: `💬 ${cut(textOf(data.message), OUTPUT_LIMIT)}`, output: '', state: 'done' });
  }

  /** running: модель сейчас отвечает. actions: от старых к новым. */
  of(taskId) {
    const { running, actions } = this.#task(taskId);
    return { running, actions };
  }

  forget(taskId) {
    this.#tasks.delete(taskId);
  }

  #task(id) {
    if (!this.#tasks.has(id)) this.#tasks.set(id, { running: false, seq: -1, actions: [] });
    return this.#tasks.get(id);
  }
}

function add(task, action) {
  task.actions = [...task.actions, action].slice(-KEEP);
}

function finish(task, message) {
  task.actions = task.actions.map((action) => (action.id === message.toolCallId
    ? { ...action, output: cut(textOf(message), OUTPUT_LIMIT), state: message.isError ? 'failed' : 'done' }
    : action));
}

function titleOf({ name, arguments: raw }) {
  try {
    return cut(TITLES[name](JSON.parse(raw)), TITLE_LIMIT);
  } catch {
    // Незнакомый инструмент или аргументы, которые модель написала с ошибкой.
    return name;
  }
}
