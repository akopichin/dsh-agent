// Боковая панель DSH: кнопка «Помощник» открывает его разговор, под ней переписка с Claude и то, что ждёт ответа владельца.
window.__ModuleLoader__.load({
  id: 'dsh-agent',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useRef, useState } = require('react');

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

    const chatStyle = { ...dialogStyle, height: '85vh', overflow: 'hidden' };
    const chatColumnStyle = { height: '100%', display: 'flex', flexDirection: 'column', gap: 12 };
    const messagesStyle = { flex: '1 1 0', minHeight: 0, overflow: 'auto' };
    const messageStyle = { margin: '0 0 16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };
    const authorStyle = { fontSize: 12, fontWeight: 600, opacity: 0.7 };

    const inputStyle = { flex: '1 1 240px', padding: '8px 12px', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid #8886', borderRadius: 8 };

    async function ask(body) {
      const response = await fetch('/dsh-agent/api', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-agent': '1' }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`DSH ответил ${response.status}`);
      return response.json();
    }

    const SEEN = 'dsh-agent/claude-seen';
    // Как в Telegram: длиннее одним сообщением не написать.
    const MESSAGE_LIMIT = 4000;

    /** Переписка с Claude из терминала: те же сообщения, что с пометкой 💬 в Telegram. */
    function ClaudeChat({ wide }) {
      const [chat, setChat] = useState({ last: null, listening: false, messages: [] });
      const [seen, setSeen] = useState(() => window.localStorage.getItem(SEEN));
      const [opened, setOpened] = useState(false);
      const [draft, setDraft] = useState('');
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
      const send = async (event) => {
        event.preventDefault();
        const text = draft.trim();
        if (text && await refresh({ text })) setDraft('');
      };
      const sendByEnter = (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) send(event);
      };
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
        h('dialog', { ref: dialog, style: chatStyle, 'aria-label': 'Переписка с Claude', onClose: () => setOpened(false) },
          h('div', { style: chatColumnStyle },
            h('div', { style: authorStyle }, chat.listening ? 'Claude слушает' : 'Claude сейчас не слушает, прочитает позже'),
            h('div', { ref: list, style: messagesStyle, tabIndex: 0, role: 'log' },
              chat.messages.length === 0 && 'Сообщений пока нет.',
              chat.messages.map(({ id, at, from, to, text }) => h('div', { key: id, style: messageStyle },
                h('div', { style: authorStyle }, `${from} → ${to}, ${new Date(at).toLocaleString('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`),
                text))),
            error && h('div', { role: 'alert' }, error),
            h('form', { style: { ...rowStyle, marginBottom: 0 }, onSubmit: send },
              h('textarea', {
                value: draft, rows: 3, maxLength: MESSAGE_LIMIT, style: { ...inputStyle, resize: 'none' }, ref: input,
                'aria-label': 'Сообщение Claude', placeholder: 'Сообщение Claude. Enter отправит, Shift+Enter новая строка',
                onChange: (event) => setDraft(event.target.value), onKeyDown: sendByEnter,
              }),
              h('button', { type: 'submit', style: buttonStyle }, 'Отправить'),
              h('button', { type: 'button', style: buttonStyle, onClick: () => dialog.current.close() }, 'Закрыть')))));
    }

    const NOTE = 'plugin:dsh-agent/message';
    const noteStyle = { margin: '12px 0', padding: '8px 12px', borderLeft: '3px solid #8886', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: '14px/1.5 system-ui' };

    const smallButtonStyle = { ...buttonStyle, height: 28, padding: '4px 10px', fontSize: 12 };

    /** Кому уйдёт ответ на сообщение. Номер стоит в начале имени агента, по нему же понимает реплай бот. */
    const replyTo = ({ from, to }) => (to !== 'Ты' ? null : from === 'Claude' ? 'claude' : from.match(/^№(\d+)/)?.[1] ?? null);

    function Reply({ to, name }) {
      const [opened, setOpened] = useState(false);
      const [draft, setDraft] = useState('');
      const [sending, setSending] = useState(false);
      const [result, setResult] = useState('');
      const send = async (event) => {
        event.preventDefault();
        const text = draft.trim();
        if (!text || sending) return;
        setSending(true);
        try {
          const { replied } = await ask({ reply: { to, text } });
          setResult(replied.text);
          if (replied.ok) {
            setDraft('');
            setOpened(false);
          }
        } catch (failure) {
          setResult(`Нет связи с помощником: ${failure.message}`);
        } finally {
          setSending(false);
        }
      };
      const onKeyDown = (event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && !event.shiftKey) send(event);
        if (event.key === 'Escape') setOpened(false);
      };
      const status = result && h('div', { role: 'status', style: { ...authorStyle, marginTop: 6 } }, result);
      if (!opened) {
        const open = () => {
          setResult('');
          setOpened(true);
        };
        return h('div', { style: { marginTop: 8 } },
          h('button', { type: 'button', style: smallButtonStyle, 'aria-label': `Ответить: ${name}`, onClick: open }, '↩️ Ответить'),
          status);
      }
      return h('form', { style: { marginTop: 8 }, onSubmit: send },
        h('textarea', {
          value: draft, rows: 3, maxLength: MESSAGE_LIMIT, autoFocus: true, style: { ...inputStyle, width: '100%', boxSizing: 'border-box', resize: 'vertical' },
          'aria-label': `Ответ: ${name}`, placeholder: 'Enter отправит, Shift+Enter новая строка',
          onChange: (event) => setDraft(event.target.value), onKeyDown,
        }),
        h('div', { style: { ...rowStyle, margin: '6px 0 0' } },
          h('button', { type: 'submit', style: smallButtonStyle, disabled: sending }, 'Отправить'),
          h('button', { type: 'button', style: smallButtonStyle, onClick: () => setOpened(false) }, 'Отмена')),
        status);
    }

    function Note({ node: { data } }) {
      const to = replyTo(data);
      return h('div', { style: noteStyle },
        h('div', { style: authorStyle }, `${data.from} → ${data.to}`),
        data.text,
        to && h(Reply, { to, name: data.from }));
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
      const [pending, setPending] = useState([]);
      const [error, setError] = useState('');
      const dialog = useRef(null);
      const closeButton = useRef(null);
      const show = () => {
        dialog.current.showModal();
        closeButton.current.focus();
      };
      const refresh = useCallback(async (body = {}) => {
        try {
          setPending((await ask(body)).pending);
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
      if (pending.length === 0) return null;
      const label = `Ждёт ответа: ${pending.length}`;
      return h('div', { style: { display: 'contents' } },
        h('button', { type: 'button', style: { ...buttonStyle, borderColor: '#d9822b' }, title: label, 'aria-label': label, onClick: show }, wide ? `🔐 ${label}` : '🔐'),
        h('dialog', { ref: dialog, style: dialogStyle, 'aria-label': 'Вопросы и разрешения' },
          error && h('p', { role: 'alert' }, error),
          pending.map(({ id, text, options, custom }) => h('section', { key: id },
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
        ctx.uiConversation.events.register(noteDefinition);
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: NOTE }, Note));
        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register(
          { name: 'sidebar.session.action', id: 'dsh-agent/open' },
          ({ wide, children }) => h('div', { style: columnStyle },
            h('button', { type: 'button', style: buttonStyle, title: 'Помощник', 'aria-label': 'Помощник', onClick: open }, wide ? '👋 Помощник' : '👋'),
            h(ClaudeChat, { wide }),
            h(Permissions, { wide }),
            children),
        ));
      },
    };
  },
});
