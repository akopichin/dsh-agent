const BODY_LIMIT = 10_000;

/** Адрес для панели в Desktop: открытые вопросы, команды для Mac, переписка с Claude, задачи и ответы агентам. Отвечает только владельцу DSH. */
export function desktopApi({ host, questions, mailbox, journal, tasks }) {
  /** to: 'claude' или номер агента. */
  const reply = async ({ to, text }) => {
    try {
      return { ok: true, text: to === 'claude' ? mailbox.send(String(text)) : await tasks.tell(Number(to), String(text)) };
    } catch (error) {
      return { ok: false, text: `Не передал: ${error.message}` };
    }
  };
  return async (request, response, peer) => {
    // Заголовок не даёт чужой странице в браузере прислать решение без спроса.
    const allowed = peer?.principal?.kind === 'owner' && request.method === 'POST' && request.headers['x-dsh-agent'] === '1';
    if (!allowed) {
      response.writeHead(403).end();
      return;
    }
    try {
      const { decide, claude, reply: message } = JSON.parse(await read(request));
      if (decide) {
        host.decide(String(decide.id), String(decide.key));
        questions.decide(decide);
        // Ответ закрывает вопрос не мгновенно, а в списке его уже быть не должно.
        await new Promise(setImmediate);
      }
      if (claude?.text) mailbox.send(String(claude.text));
      const replied = message?.text ? await reply(message) : undefined;
      const answer = JSON.stringify({
        replied,
        tasks: tasks.board(),
        pending: [...questions.pending(), ...host.pending()],
        claude: { last: journal.lastToOwner, listening: mailbox.listening, messages: claude ? journal.messages : [] },
      });
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(answer);
    } catch {
      response.writeHead(400).end();
    }
  };
}

async function read(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > BODY_LIMIT) throw new Error('слишком длинный запрос');
  }
  return body;
}
