const BODY_LIMIT = 10_000;

/** Адрес для карточки в Desktop: отдаёт открытые вопросы агентов и команды для Mac, принимает ответ. Отвечает только владельцу DSH. */
export function desktopApi(host, questions) {
  return async (request, response, peer) => {
    // Заголовок не даёт чужой странице в браузере прислать решение без спроса.
    const allowed = peer?.principal?.kind === 'owner' && request.method === 'POST' && request.headers['x-dsh-agent'] === '1';
    if (!allowed) {
      response.writeHead(403).end();
      return;
    }
    try {
      const { decide } = JSON.parse(await read(request));
      if (decide) {
        host.decide(String(decide.id), String(decide.key));
        questions.decide(decide);
        // Ответ закрывает вопрос не мгновенно, а в списке его уже быть не должно.
        await new Promise(setImmediate);
      }
      const answer = JSON.stringify({ pending: [...questions.pending(), ...host.pending()] });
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
