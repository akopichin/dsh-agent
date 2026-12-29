// Боковая панель DSH: кнопка «Помощник» открывает его разговор, под ней переписка с Claude, задачи агентов и то, что ждёт ответа владельца.
window.__ModuleLoader__.load({
  id: 'dsh-agent',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useRef, useState, useSyncExternalStore } = require('react');

    const REFRESH_MS = 3000;
    const buttonStyle = {
      flex: 'none', height: 38, padding: '8px 12px', overflow: 'hidden', whiteSpace: 'nowrap', cursor: 'pointer',
      font: 'inherit', fontSize: 14, fontWeight: 500, color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-button-elevated-fill)',
      border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md)',
    };
    const columnStyle = { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 };
    const dialogStyle = {
      width: 'min(680px, 90vw)', maxHeight: '85vh', overflow: 'auto', padding: 20, boxSizing: 'border-box', font: '14px/1.5 system-ui',
      color: 'CanvasText', background: 'Canvas', border: '1px solid #8886', borderRadius: 12,
    };
    const textStyle = { margin: '0 0 12px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: '13px/1.5 ui-monospace, monospace' };
    const rowStyle = { display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 20 };

    // Цвета берём у DSH: они сами меняются вместе с темой.
    const CSS = `
      .dsh-agent-chat { width: min(760px, 92vw); height: min(820px, 88vh); max-width: none; max-height: none; padding: 0; overflow: hidden;
        font: 14px/1.55 var(--dsw-font-family, system-ui); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1);
        border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xl); box-shadow: 0 24px 64px #0004; }
      .dsh-agent-chat::backdrop { background: var(--dsw-alias-bg-mask-1); }
      .dsh-agent-column { height: 100%; display: flex; flex-direction: column; }
      .dsh-agent-header { display: flex; align-items: center; gap: 10px; padding: 14px 16px 14px 20px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
      .dsh-agent-title { font-size: 16px; font-weight: 600; }
      .dsh-agent-status { flex: 1; display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
      .dsh-agent-status::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
      .dsh-agent-status[data-on=true]::before { background: var(--dsw-alias-state-success-primary); }
      .dsh-agent-close { width: 32px; height: 32px; padding: 0; font-size: 20px; line-height: 1; cursor: pointer; color: var(--dsw-alias-label-secondary);
        background: none; border: 0; border-radius: var(--dsw-radius-sm); }
      .dsh-agent-close:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .dsh-agent-messages { flex: 1 1 0; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 14px; padding: 20px; outline: none; }
      .dsh-agent-empty { margin: auto; color: var(--dsw-alias-label-tertiary); }
      .dsh-agent-message { max-width: 82%; align-self: flex-start; }
      .dsh-agent-message[data-mine=true] { align-self: flex-end; }
      .dsh-agent-meta { margin: 0 4px 4px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
      .dsh-agent-message[data-mine=true] .dsh-agent-meta { text-align: right; }
      .dsh-agent-bubble { padding: 10px 14px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--dsw-alias-interactive-bg-hover);
        border-radius: var(--dsw-radius-lg); border-bottom-left-radius: 4px; }
      .dsh-agent-message[data-mine=true] .dsh-agent-bubble { background: var(--dsw-alias-state-business-tertiary);
        border-radius: var(--dsw-radius-lg); border-bottom-right-radius: 4px; }
      .dsh-agent-alert { margin: 0 20px 8px; font-size: 13px; color: var(--dsw-alias-state-error-primary); }
      .dsh-agent-composer { display: flex; align-items: flex-end; gap: 8px; padding: 8px 8px 8px 16px; background: var(--dsw-specific-input-major);
        border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-xl); }
      .dsh-agent-composer:focus-within { border-color: var(--dsw-alias-state-business-primary); }
      .dsh-agent-composer textarea { flex: 1; min-width: 0; max-height: 200px; padding: 6px 0; resize: none; field-sizing: content; font: inherit;
        color: inherit; background: none; border: 0; outline: none; box-shadow: none; }
      .dsh-agent-composer textarea::placeholder { color: var(--dsw-alias-label-tertiary); }
      .dsh-agent-send { flex: none; width: 34px; height: 34px; padding: 0; font-size: 18px; line-height: 1; cursor: pointer; color: #fff;
        background: var(--dsw-alias-button-info-fill); border: 0; border-radius: 50%; }
      .dsh-agent-send:disabled { opacity: 0.4; cursor: default; }
      .dsh-agent-task { display: grid; gap: 8px; padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); }
      .dsh-agent-task-name { font-weight: 600; overflow-wrap: anywhere; }
      .dsh-agent-now { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 12px/1.6 ui-monospace, monospace; }
      .dsh-agent-progress { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13px; color: var(--dsw-alias-label-secondary); }
      .dsh-agent-task summary { cursor: pointer; font-size: 13px; color: var(--dsw-alias-label-secondary); }
      .dsh-agent-action { margin-top: 8px; font: 12px/1.5 ui-monospace, monospace; }
      .dsh-agent-action-title { white-space: pre-wrap; overflow-wrap: anywhere; }
      .dsh-agent-action[data-state=failed] .dsh-agent-action-title { color: var(--dsw-alias-state-error-primary); }
      .dsh-agent-output { max-height: 160px; margin: 4px 0 0; padding: 6px 10px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit;
        color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); border-radius: var(--dsw-radius-sm); }
      .dsh-agent-send:focus-visible, .dsh-agent-close:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
    `;
    const authorStyle = { fontSize: 12, fontWeight: 600, opacity: 0.7 };

    const inputStyle = { flex: '1 1 240px', padding: '8px 12px', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid #8886', borderRadius: 8 };

    /** Последний ответ плагина. pending: что ждёт ответа владельца, tasks: последние задачи. null: ещё не знаем. */
    let known = { pending: null, tasks: null };
    const watchers = new Set();
    const watchKnown = (watcher) => {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    };
    const usePending = () => useSyncExternalStore(watchKnown, () => known.pending);
    const useTasks = () => useSyncExternalStore(watchKnown, () => known.tasks);

    async function ask(body) {
      const response = await fetch('/dsh-agent/api', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-agent': '1' }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`DSH ответил ${response.status}`);
      const answer = await response.json();
      known = answer;
      watchers.forEach((watcher) => watcher());
      return answer;
    }

    /** Кнопки под командой в переписке: тот же вопрос, что в Telegram и под «🔐 Ждёт ответа». */
    function Decision({ id }) {
      const waiting = usePending();
      const [error, setError] = useState('');
      if (waiting === null) return null;
      const question = waiting.find((item) => item.id === id);
      if (!question) return h('div', { style: { ...authorStyle, marginTop: 8 } }, 'Ответ получен, кнопки закрыты');
      const decide = (key) => ask({ decide: { id, key } }).then(() => setError(''), (failure) => setError(`Нет связи с помощником: ${failure.message}`));
      return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 } },
        question.options.map(({ key, label }) => h('button', { key, type: 'button', style: buttonStyle, onClick: () => decide(key) }, label)),
        error && h('div', { role: 'alert' }, error));
    }

    const SEEN = 'dsh-agent/claude-seen';
    // Как в Telegram: длиннее одним сообщением не написать.
    const MESSAGE_LIMIT = 4000;

    /** Поле ввода с кнопкой внутри. onSend(текст) возвращает true, если текст ушёл: тогда поле очищается. */
    function Composer({ label, onSend, onEscape, input }) {
      const [draft, setDraft] = useState('');
      const [sending, setSending] = useState(false);
      const text = draft.trim();
      const send = async (event) => {
        event.preventDefault();
        if (!text || sending) return;
        setSending(true);
        const sent = await onSend(text);
        setSending(false);
        if (sent) setDraft('');
      };
      const onKeyDown = (event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && !event.shiftKey) send(event);
        if (event.key === 'Escape') onEscape?.();
      };
      return h('form', { className: 'dsh-agent-composer', onSubmit: send },
        h('textarea', {
          value: draft, rows: 1, maxLength: MESSAGE_LIMIT, ref: input, 'aria-label': label, readOnly: sending,
          placeholder: 'Enter отправит, Shift+Enter новая строка', onChange: (event) => setDraft(event.target.value), onKeyDown,
        }),
        h('button', { type: 'submit', className: 'dsh-agent-send', title: 'Отправить', 'aria-label': 'Отправить', disabled: !text || sending }, '↑'));
    }

    /** Переписка с Claude из терминала: те же сообщения, что с пометкой 💬 в Telegram. */
    function ClaudeChat({ wide }) {
      const [chat, setChat] = useState({ last: null, listening: false, messages: [] });
      const [seen, setSeen] = useState(() => window.localStorage.getItem(SEEN));
      const [opened, setOpened] = useState(false);
      const [error, setError] = useState('');
      const dialog = useRef(null);
      const list = useRef(null);
      const input = useRef(null);
      const show = () => {
        dialog.current.showModal();
        input.current.focus();
        setOpened(true);
      };
      const refresh = useCallback(async (message = {}) => {
        try {
          const { claude } = await ask(opened ? { claude: message } : {});
          setChat(claude);
          setError('');
          return true;
        } catch (failure) {
          setError(`Нет связи с помощником: ${failure.message}`);
          return false;
        }
      }, [opened]);
      useEffect(() => {
        refresh();
        const timer = setInterval(refresh, REFRESH_MS);
        return () => clearInterval(timer);
      }, [refresh]);
      const newest = chat.messages.at(-1)?.id;
      useEffect(() => {
        if (!opened) return;
        list.current.scrollTop = list.current.scrollHeight;
        if (!chat.last) return;
        window.localStorage.setItem(SEEN, chat.last);
        setSeen(chat.last);
      }, [opened, newest, chat.last]);
      const unread = chat.last !== null && chat.last !== seen;
      const label = unread ? 'Claude: новое сообщение' : 'Claude';
      return h('div', { style: { display: 'contents' } },
        h('button', {
          type: 'button', style: unread ? { ...buttonStyle, borderColor: '#d9822b' } : buttonStyle, title: label, 'aria-label': label,
          onClick: show,
        }, `💬${wide ? ' Claude' : ''}${unread ? ' •' : ''}`),
        h('dialog', { ref: dialog, className: 'dsh-agent-chat', 'aria-label': 'Переписка с Claude', onClose: () => setOpened(false) },
          h('div', { className: 'dsh-agent-column' },
            h('div', { className: 'dsh-agent-header' },
              h('div', { className: 'dsh-agent-title' }, 'Claude'),
              h('div', { className: 'dsh-agent-status', 'data-on': chat.listening }, chat.listening ? 'слушает' : 'сейчас не слушает, прочитает позже'),
              h('button', { type: 'button', className: 'dsh-agent-close', title: 'Закрыть', 'aria-label': 'Закрыть', onClick: () => dialog.current.close() }, '×')),
            h('div', { ref: list, className: 'dsh-agent-messages', tabIndex: 0, role: 'log' },
              chat.messages.length === 0 && h('div', { className: 'dsh-agent-empty' }, 'Сообщений пока нет.'),
              chat.messages.map(({ id, at, from, to, text, ask: command }) => h('div', { key: id, className: 'dsh-agent-message', 'data-mine': from === 'Ты' },
                h('div', { className: 'dsh-agent-meta' }, `${from} → ${to}, ${new Date(at).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`),
                h('div', { className: 'dsh-agent-bubble' }, text, command && h(Decision, { id: command }))))),
            error && h('div', { role: 'alert', className: 'dsh-agent-alert' }, error),
            h('div', { style: { padding: '0 16px 16px' } },
              h(Composer, { label: 'Сообщение Claude', input, onSend: (text) => refresh({ text }) })))));
    }

    const NOTE = 'plugin:dsh-agent/message';
    const noteStyle = { margin: '12px 0', padding: '8px 12px', borderLeft: '3px solid #8886', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: '14px/1.5 system-ui' };

    const smallButtonStyle = { ...buttonStyle, height: 28, padding: '4px 10px', fontSize: 12 };

    /** Кому уйдёт ответ на сообщение. Номер стоит в начале имени агента, по нему же понимает реплай бот. */
    const replyTo = ({ from, to }) => (to !== 'Ты' ? null : from === 'Claude' ? 'claude' : from.match(/^№(\d+)/)?.[1] ?? null);

    function Reply({ to, name, label = '↩️ Ответить' }) {
      const [opened, setOpened] = useState(false);
      const [result, setResult] = useState('');
      const input = useRef(null);
      useEffect(() => {
        if (opened) input.current.focus();
      }, [opened]);
      const send = async (text) => {
        try {
          const { replied } = await ask({ reply: { to, text } });
          setResult(replied.text);
          setOpened(!replied.ok);
          return replied.ok;
        } catch (failure) {
          setResult(`Нет связи с помощником: ${failure.message}`);
          return false;
        }
      };
      const toggle = () => {
        setResult('');
        setOpened(!opened);
      };
      return h('div', { style: { marginTop: 8, display: 'grid', gap: 6, justifyItems: 'start' } },
        opened && h('div', { style: { width: '100%' } }, h(Composer, { label: `Ответ: ${name}`, input, onSend: send, onEscape: toggle })),
        h('button', { type: 'button', style: smallButtonStyle, 'aria-label': `${opened ? 'Отмена' : 'Ответить'}: ${name}`, onClick: toggle }, opened ? 'Отмена' : label),
        result && h('div', { role: 'status', style: authorStyle }, result));
    }

    /** Открывает разговор агента. Задаётся при запуске: нужен доступ к DSH. */
    let openSession = () => {};

    const MARKS = { done: '✅', failed: '❌', stopped: '⏹' };
    const ago = (at) => {
      const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000));
      return minutes < 60 ? `${minutes} мин` : `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
    };

    /** Что делает агент. full: ещё и прогресс с последними действиями. onOpen вызывается перед переходом в разговор. */
    function TaskCard({ task, full, onOpen = () => {} }) {
      const { number, title, worker, folder, session, status, state, startedAt, progress, helpers, commands, actions } = task;
      const name = `№${number} ${worker}`;
      const active = status === 'active';
      const now = actions.at(-1);
      const about = [folder, active && ago(startedAt), helpers > 0 && `подагентов: ${helpers}`, commands > 0 && `команд в фоне: ${commands}`].filter(Boolean);
      const open = () => {
        onOpen();
        openSession(session);
      };
      return h('section', { className: 'dsh-agent-task', 'aria-label': name },
        h('div', { className: 'dsh-agent-status', 'data-on': state === 'работает' }, `${MARKS[status] ? `${MARKS[status]} ` : ''}${name}, ${state} · ${about.join(' · ')}`),
        h('div', { className: 'dsh-agent-task-name' }, title),
        now && h('div', { className: 'dsh-agent-now', title: now.title }, now.title),
        full && active && progress && h('div', { className: 'dsh-agent-progress' }, progress),
        full && actions.length > 0 && h('details', null,
          h('summary', null, `Последние действия: ${actions.length}`),
          actions.toReversed().map((action) => h('div', { key: action.id, className: 'dsh-agent-action', 'data-state': action.state },
            h('div', { className: 'dsh-agent-action-title' }, `${new Date(action.at).toLocaleTimeString('ru')}  ${action.title}`),
            action.output && h('pre', { className: 'dsh-agent-output' }, action.output)))),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'start', gap: 8 } },
          session && h('button', { type: 'button', style: smallButtonStyle, 'aria-label': `Открыть разговор: ${name}`, onClick: open }, 'Открыть разговор'),
          full && active && h('div', { style: { flex: '1 1 0', marginTop: -8 } }, h(Reply, { to: String(number), name, label: 'Написать' }))));
    }

    function Tasks({ wide }) {
      const tasks = useTasks() ?? [];
      const dialog = useRef(null);
      const closeButton = useRef(null);
      if (tasks.length === 0) return null;
      const working = tasks.filter(({ status }) => status === 'active').length;
      const label = working > 0 ? `Работают: ${working}` : 'Задачи';
      const show = () => {
        dialog.current.showModal();
        closeButton.current.focus();
      };
      const close = () => dialog.current.close();
      return h('div', { style: { display: 'contents' } },
        h('button', { type: 'button', style: buttonStyle, title: label, 'aria-label': label, onClick: show }, wide ? `🤖 ${label}` : '🤖'),
        h('dialog', { ref: dialog, className: 'dsh-agent-chat', 'aria-label': 'Задачи агентов' },
          h('div', { className: 'dsh-agent-column' },
            h('div', { className: 'dsh-agent-header' },
              h('div', { className: 'dsh-agent-title', style: { flex: 1 } }, 'Задачи'),
              h('button', { type: 'button', ref: closeButton, className: 'dsh-agent-close', title: 'Закрыть', 'aria-label': 'Закрыть', onClick: close }, '×')),
            h('div', { className: 'dsh-agent-messages', tabIndex: 0 },
              tasks.map((task) => h(TaskCard, { key: task.number, task, full: true, onOpen: close }))))));
    }

    /** Живая карточка под сообщением помощника о новой задаче. */
    function TaskNote({ number, title }) {
      const tasks = useTasks();
      const task = tasks?.find((item) => item.number === number);
      return h('div', { style: { margin: '12px 0' } },
        task ? h(TaskCard, { task }) : h('div', { className: 'dsh-agent-task' }, `№${number} ${title}${tasks ? ', закончена раньше' : ''}`));
    }

    function Note({ node: { data } }) {
      if (data.task) return h(TaskNote, { number: data.task, title: data.title });
      const to = replyTo(data);
      return h('div', { style: noteStyle },
        h('div', { style: authorStyle }, `${data.from} → ${data.to}`),
        data.text,
        data.ask && h(Decision, { id: data.ask }),
        to && !data.ask && h(Reply, { to, name: data.from }));
    }

    /** Сообщения мимо помощника в его разговоре: их пишет ChatNotes. */
    const noteDefinition = {
      kind: NOTE,
      target: 'chat',
      match: ({ type, seq }) => (type === NOTE ? { id: String(seq), role: 'start' } : null),
      start: (_context, { event }) => event,
      update: ({ state }) => state,
      buildViewNode: ({ key, id, state, start }) => state && {
        // input: при сворачивании хода запись остаётся на виду.
        key, id, kind: NOTE, target: 'chat', anchorSeq: state.seq, location: start.location, visibility: 'visible', groupTree: 'input', data: state.data,
      },
    };

    function Permissions({ wide }) {
      const waiting = usePending() ?? [];
      const [error, setError] = useState('');
      const dialog = useRef(null);
      const closeButton = useRef(null);
      const show = () => {
        dialog.current.showModal();
        closeButton.current.focus();
      };
      const refresh = useCallback(async (body = {}) => {
        try {
          await ask(body);
          setError('');
        } catch (failure) {
          setError(`Нет связи с помощником: ${failure.message}`);
        }
      }, []);
      const reply = (event, id) => {
        event.preventDefault();
        const text = new FormData(event.currentTarget).get('text').trim();
        if (text) refresh({ decide: { id, text } });
      };
      useEffect(() => {
        refresh();
        const timer = setInterval(refresh, REFRESH_MS);
        return () => clearInterval(timer);
      }, [refresh]);
      if (waiting.length === 0) return null;
      const label = `Ждёт ответа: ${waiting.length}`;
      return h('div', { style: { display: 'contents' } },
        h('button', { type: 'button', style: { ...buttonStyle, borderColor: '#d9822b' }, title: label, 'aria-label': label, onClick: show }, wide ? `🔐 ${label}` : '🔐'),
        h('dialog', { ref: dialog, style: dialogStyle, 'aria-label': 'Вопросы и разрешения' },
          error && h('p', { role: 'alert' }, error),
          waiting.map(({ id, text, options, custom }) => h('section', { key: id },
            h('pre', { style: textStyle }, text),
            h('div', { style: rowStyle }, options.map((option) => h('button', {
              key: option.key, type: 'button', style: buttonStyle, onClick: () => refresh({ decide: { id, key: option.key } }),
            }, option.label))),
            custom && h('form', { style: rowStyle, onSubmit: (event) => reply(event, id) },
              h('input', { name: 'text', style: inputStyle, 'aria-label': 'Свой ответ', placeholder: 'Свой ответ', autoComplete: 'off' }),
              h('button', { type: 'submit', style: buttonStyle }, 'Ответить')))),
          // Выбрана сразу, чтобы случайный Enter ничего не разрешил.
          h('button', { type: 'button', style: buttonStyle, ref: closeButton, onClick: () => dialog.current.close() }, 'Закрыть')));
    }

    return {
      inject: ['slots', 'sessions', 'uiWorkspace', 'uiConversation'],
      apply(ctx) {
        // С этим же набором инструментов владелец мог завести и свой разговор, поэтому важно и имя.
        const assistant = () => {
          const sessions = Object.values(ctx.sessions.list.getSnapshot().byId)
            .filter(({ projectionValues, blank }) => projectionValues?.agentPreset === 'dsh-agent-main' && !blank);
          return sessions.find(({ title }) => title === 'Помощник') ?? sessions[0];
        };
        const open = () => {
          const session = assistant();
          if (session) ctx.uiWorkspace.openSession(session.id);
          else window.alert('Помощник ещё не готов. Если это не пройдёт за минуту, причина в ~/.dsh-agent/plugin.log');
        };
        openSession = (id) => ctx.uiWorkspace.openSession(id);
        ctx.uiConversation.events.register(noteDefinition);
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: NOTE }, Note));
        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register(
          { name: 'sidebar.session.action', id: 'dsh-agent/open' },
          ({ wide, children }) => h('div', { style: columnStyle },
            h('style', null, CSS),
            h('button', { type: 'button', style: buttonStyle, title: 'Помощник', 'aria-label': 'Помощник', onClick: open }, wide ? '👋 Помощник' : '👋'),
            h(ClaudeChat, { wide }),
            h(Tasks, { wide }),
            h(Permissions, { wide }),
            children),
        ));
      },
    };
  },
});
