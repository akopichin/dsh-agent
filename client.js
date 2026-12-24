// Кнопка «Помощник» в боковой панели DSH: открывает разговор главного.
window.__ModuleLoader__.load({
  id: 'dsh-agent',
  factory(require) {
    const { createElement: h } = require('react');

    const buttonStyle = {
      flex: 'none', height: 38, padding: '8px 12px', overflow: 'hidden', whiteSpace: 'nowrap', cursor: 'pointer',
      font: 'inherit', fontSize: 14, fontWeight: 500, color: 'var(--dsw-alias-label-primary)',
      background: 'var(--dsw-alias-button-elevated-fill)',
      border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md)',
    };
    const columnStyle = { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 };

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
            children),
        ));
      },
    };
  },
});
