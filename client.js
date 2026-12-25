// Боковая панель DSH: кнопка «Помощник» открывает его разговор, под ней видно, что ждёт ответа владельца.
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

    const inputStyle = { flex: '1 1 240px', padding: '8px 12px', font: 'inherit', color: 'inherit', background: 'transparent', border: '1px solid #8886', borderRadius: 8 };

    async function ask(body) {
      const response = await fetch('/dsh-agent/api', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-agent': '1' }, body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`DSH ответил ${response.status}`);
      return (await response.json()).pending;
    }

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
          setPending(await ask(body));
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
      inject: ['slots', 'sessions', 'uiWorkspace'],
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
        ctx.slots.inject('sidebar.session.action', () => ctx.slots.register(
          { name: 'sidebar.session.action', id: 'dsh-agent/open' },
          ({ wide, children }) => h('div', { style: columnStyle },
            h('button', { type: 'button', style: buttonStyle, title: 'Помощник', 'aria-label': 'Помощник', onClick: open }, wide ? '👋 Помощник' : '👋'),
            h(Permissions, { wide }),
            children),
        ));
      },
    };
  },
});
