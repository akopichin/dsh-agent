import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { split, toHtml } from '../src/telegram-format.js';
import { MENU } from '../src/telegram-menu.js';
import { Telegram } from '../src/telegram.js';

/** Поддельный Bot API: answer(method, params) возвращает тело ответа или null, чтобы оборвать соединение. */
async function serve(t, answer) {
  const calls = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const method = request.url.split('/').at(-1);
    const params = JSON.parse(body);
    calls.push({ method, params });
    const reply = answer(method, params, calls);
    if (reply === null) request.socket.destroy();
    else response.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const telegram = new Telegram({ token: 'СЕКРЕТ', chatId: '7', apiBase: `http://127.0.0.1:${server.address().port}`, retryDelayMs: 1 });
  return { telegram, calls };
}

const ok = (result = true) => ({ ok: true, result });
const signal = () => new AbortController().signal;

test('разметка модели переводится, остальное экранируется', () => {
  assert.equal(toHtml('# Итог\n**да** `a<b` [сайт](https://x.y) 1 < 2'),
    '<b>Итог</b>\n<b>да</b> <code>a&lt;b</code> <a href="https://x.y">сайт</a> 1 &lt; 2');
  assert.equal(toHtml('```sh\necho **a** <b>\n```'), '<pre>echo **a** &lt;b&gt;</pre>');
  assert.equal(toHtml('Запусти ```npm test``` и **жди**'), 'Запусти <code>npm test</code> и <b>жди</b>');
  assert.equal(toHtml('Знак ``` и текст'), 'Знак ``` и текст');
  assert.equal(toHtml('- так:\n  ```\n  a\n  ```\nдальше'), '- так:\n<pre>  a</pre>\nдальше');
  assert.equal(toHtml('```\nоборван'), '<pre>оборван</pre>');
});

test('длинный текст делится по абзацам, блок кода остаётся блоком', () => {
  assert.deepEqual(split('короткий', 100), ['короткий']);
  assert.deepEqual(split(`${'а'.repeat(60)}\n\n${'б'.repeat(60)}`, 100), ['а'.repeat(60), 'б'.repeat(60)]);
  const parts = split(`\`\`\`\n${'строка\n'.repeat(40)}\`\`\``, 100);
  assert.ok(parts.length > 2);
  for (const part of parts) assert.equal(part.split('```').length % 2, 1);
});

test('чужие сообщения не доходят, но номер обновления сдвигается', async (t) => {
  const from = (chat, author, text) => ({ chat: { id: chat }, from: { id: author }, text, message_id: 1 });
  const { telegram, calls } = await serve(t, (method, { offset }) => ok(offset > 3 ? [] : [
    { update_id: 3, message: from(666, 7, 'другой чат') }, { update_id: 4, message: from(7, 666, 'другой автор') },
    { update_id: 5, callback_query: { id: 'x', from: { id: 666 }, message: from(7, 1), data: 'd' } },
    { update_id: 6, message: from(7, 7, 'свой') }, { update_id: 7, callback_query: { id: 'y', from: { id: 7 }, message: from(7, 1), data: 'd' } }]));
  const seen = [];
  for await (const { id, message, button } of telegram.updates(0, signal())) {
    seen.push([id, message?.text ?? button?.id]);
    if (seen.length === 5) break;
  }
  assert.deepEqual(seen, [[3, undefined], [4, undefined], [5, undefined], [6, 'свой'], [7, 'y']]);
  assert.equal(calls[0].params.offset, 0);
});

test('обрыв, 429 и 502 пережидаются, сообщение уходит один раз', async (t) => {
  const replies = [null, { ok: false, error_code: 429, description: 'мало', parameters: { retry_after: 0 } },
    { ok: false, error_code: 502, description: 'плохо' }, ok()];
  const { telegram, calls } = await serve(t, () => replies.shift());
  await telegram.send('привет', signal());
  assert.equal(calls.length, 4);
});

test('неправильная разметка не мешает тексту дойти', async (t) => {
  const { telegram, calls } = await serve(t, (method, { parse_mode: mode }) => (mode
    ? { ok: false, error_code: 400, description: "can't parse entities" } : ok()));
  await telegram.send('**текст**', signal());
  assert.equal(calls.at(-1).params.text, '**текст**');
});

test('буквальный текст доходит целиком и без разметки, кнопки под последней частью', async (t) => {
  const { telegram, calls } = await serve(t, () => ok({ message_id: 1, date: 5 }));
  const text = `**a** \`b\` [x](https://y.z)\n\n${' ```\n'.repeat(1500)}конец`;
  const sent = await telegram.send(text, signal(), { plain: true, buttons: [{ label: 'Да', data: 'd' }] });
  assert.equal(calls.map(({ params }) => params.text).join(''), text);
  assert.ok(calls.every(({ params }) => params.parse_mode === undefined));
  assert.deepEqual(calls.map(({ params }) => params.reply_markup !== undefined), [false, false, true]);
  assert.equal(sent.date, 5);
});

test('отказ показывает причину без токена, украшения не бросают ошибок', async (t) => {
  const { telegram } = await serve(t, () => ({ ok: false, error_code: 403, description: 'bot was blocked' }));
  await assert.rejects(telegram.send('привет', signal()), (error) => /blocked/.test(error.message) && !/СЕКРЕТ/.test(error.stack));
  await telegram.react(1);
  await telegram.typing();
});

test('файл скачивается по ссылке из getFile, ошибка не раскрывает токен', async (t) => {
  const server = http.createServer((request, response) => {
    if (request.url === `/bot${encodeURIComponent('СЕКРЕТ')}/getFile`) response.end(JSON.stringify(ok({ file_path: 'photos/1.jpg' })));
    else if (request.url === `/file/bot${encodeURIComponent('СЕКРЕТ')}/photos/1.jpg` && !server.broken) response.end('байты');
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const telegram = new Telegram({ token: 'СЕКРЕТ', chatId: '7', apiBase: `http://127.0.0.1:${server.address().port}` });
  assert.equal((await telegram.download('f', signal())).toString(), 'байты');
  server.broken = true;
  await assert.rejects(telegram.download('f', signal()), (error) => /404/.test(error.message) && !error.message.includes('СЕКРЕТ'));
});

test('меню команд получает только владелец, в нём все команды и ничего лишнего', async (t) => {
  const { telegram, calls } = await serve(t, () => ok());
  await telegram.setMenu(MENU, signal());
  assert.equal(calls[0].method, 'setMyCommands');
  assert.deepEqual(calls[0].params.scope, { type: 'chat', chat_id: 7 });
  const plugin = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const handled = [...plugin.matchAll(/^ {4}'\/(\w+)':/gm)].map(([, name]) => name).filter((name) => name !== 'list');
  // /list работает по-старому, но в меню вместо него /agents.
  // Этих двух в таблице команд нет: /status разбирает чат, /clodik сам помощник.
  assert.deepEqual(MENU.map(({ command }) => command).sort(), [...new Set([...handled, 'status', 'clodik'])].sort());
  for (const { command, description } of MENU) assert.ok(/^[a-z\d_]{1,32}$/.test(command) && description.length <= 256);
});

/** Папка с файлами и Bot API, который разбирает формы. answer(метод, номер вызова) возвращает тело ответа. */
async function serveFiles(t, answer = () => ok()) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
  const calls = [];
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const method = request.url.split('/').at(-1);
    const parsed = new Response(Buffer.concat(chunks), { headers: { 'content-type': request.headers['content-type'] } });
    const params = method === 'sendMessage' ? await parsed.json() : Object.fromEntries(await parsed.formData());
    calls.push({ method, params });
    response.end(JSON.stringify(answer(method, calls.length)));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const telegram = new Telegram({ token: 'СЕКРЕТ', chatId: '7', apiBase: `http://127.0.0.1:${server.address().port}`, retryDelayMs: 1 });
  const file = (name, size = 4) => { fs.writeFileSync(path.join(folder, name), ''); fs.truncateSync(path.join(folder, name), size); return path.join(folder, name); };
  return { telegram, calls, file };
}

const MB = 1024 * 1024;

test('картинка, видео и музыка видны в чате, остальное уходит документом под своим именем', async (t) => {
  const { telegram, calls, file } = await serveFiles(t);
  for (const name of ['скрин.PNG', 'ролик.mp4', 'кот.gif', 'песня.mp3', 'отчёт.pdf', 'ролик.mov']) await telegram.sendFile(file(name), 'подпись', signal());
  await telegram.sendFile(file('большая.png', 11 * MB), '', signal());
  await telegram.sendFile(file('точная.png'), '', signal(), { asFile: true });
  assert.deepEqual(calls.map(({ method }) => method),
    ['sendPhoto', 'sendVideo', 'sendAnimation', 'sendAudio', 'sendDocument', 'sendDocument', 'sendDocument', 'sendDocument']);
  const { chat_id: chat, caption, document } = calls[4].params;
  assert.deepEqual([chat, caption, document.name, document.size], ['7', 'подпись', 'отчёт.pdf', 4]);
});

test('скриншот DSH без расширения виден картинкой', async (t) => {
  const { telegram, calls, file } = await serveFiles(t);
  for (const [name, start] of [['aa', '\x89PNG\r\n'], ['bb', '\xff\xd8\xff\xe0'], ['cc', 'RIFF\x0a\x00\x00\x00WEBP'], ['dd', 'просто текст']]) {
    const saved = file(name);
    fs.writeFileSync(saved, Buffer.from(start, name === 'dd' ? 'utf8' : 'latin1'));
    await telegram.sendFile(saved, '', signal());
  }
  assert.deepEqual(calls.map(({ method, params }) => [method, (params.photo ?? params.document).name]),
    [['sendPhoto', 'aa.png'], ['sendPhoto', 'bb.jpg'], ['sendPhoto', 'cc.webp'], ['sendDocument', 'dd']]);
});

test('сбой пережидается, непонятая картинка уходит документом, длинная подпись не теряется', async (t) => {
  const { telegram, calls, file } = await serveFiles(t, (method, number) => {
    if (number === 1) return { ok: false, error_code: 502, description: 'Bad Gateway' };
    return method === 'sendPhoto' ? { ok: false, error_code: 400, description: 'PHOTO_INVALID_DIMENSIONS' } : ok();
  });
  await telegram.sendFile(file('лента.png'), 'я'.repeat(2000), signal());
  assert.deepEqual(calls.map(({ method }) => method), ['sendPhoto', 'sendPhoto', 'sendDocument', 'sendMessage']);
  assert.equal(calls[3].params.text.length, 2000);
});

test('слишком большой и пустой файл не отправляются, 50 МБ проходят', async (t) => {
  const { telegram, calls, file } = await serveFiles(t);
  await assert.rejects(telegram.sendFile(file('архив.zip', 50 * MB + 1), '', signal()), /51 МБ, а бот может отправить до 50 МБ/);
  await assert.rejects(telegram.sendFile(file('пусто.txt', 0), '', signal()), /пустой/);
  assert.deepEqual(calls, []);
  await telegram.sendFile(file('архив.zip', 50 * MB), '', signal());
  assert.equal(calls[0].params.document.size, 50 * MB);
});
