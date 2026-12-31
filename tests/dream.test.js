import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { OWNER } from '../src/claude-journal.js';
import { Dream } from '../src/dream.js';
import { Store } from '../src/store.js';

const at = (day, hour) => new Date(2026, 11, day, hour).getTime();

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-'));
  const store = new Store(path.join(root, 'state.db'));
  const env = { store, sent: [], asked: [], facts: [], given: [], problems: [], time: at(30, 15), answer: { new: [], closed: [] } };
  const telegram = { send: async (text, signal, { buttons = [] } = {}) => { env.sent.push({ text, buttons }); } };
  const ask = async (rules, text) => {
    env.asked.push(text);
    if (env.answer instanceof Error) throw env.answer;
    return typeof env.answer === 'string' ? env.answer : `\`\`\`json\n${JSON.stringify(env.answer)}\n\`\`\``;
  };
  const dream = new Dream({ store, telegram, ask, remember: (fact) => env.facts.push(fact), assign: async (...args) => { env.given.push(args); }, terminal: async (...args) => { (env.ranges ??= []).push(args); if (env.terminal instanceof Error) throw env.terminal; return (env.terminal ?? []).filter((message) => message.at > args[0] && message.at <= args[1]); }, log: (text) => env.problems.push(text), now: () => env.time });
  t.after(async () => { await dream.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  env.dream = dream;
  env.owner = (text) => dream.hear({ from: OWNER, to: 'Помощник', text });
  env.settled = async (count) => { while (env.sent.length < count) await new Promise((resolve) => { setTimeout(resolve, 2); }); };
  return env;
}

const OPEN = { kind: 'open', text: 'Сравнить tinyASR с виспером', quote: 'попробовать tinyASR, это на потом' };

test('ночью разбирает вчерашнее, утром напоминает дважды и отстаёт', async (t) => {
  const env = setup(t);
  env.owner('Может  попробовать tinyASR,\nэто на потом');
  env.answer = { new: [OPEN], closed: [] };
  await env.dream.tick();
  assert.equal(env.asked.length, 0, 'день ещё не кончился');
  env.time = at(31, 5);
  await env.dream.tick();
  await env.dream.tick();
  assert.equal(env.asked.length, 1);
  assert.match(env.asked[0], /Владелец → Помощник:\nМожет/);
  assert.equal(env.sent.length, 0, 'ночью молчит');
  env.time = at(31, 10);
  await env.dream.tick();
  await env.dream.tick();
  assert.equal(env.sent.length, 1);
  assert.match(env.sent[0].text, /1\. Сравнить tinyASR[^]*«попробовать tinyASR, это на потом», 30\.12/);
  assert.deepEqual(env.sent[0].buttons[0].map(({ data }) => data), ['dream:1:done', 'dream:1:later', 'dream:1:drop', 'dream:1:assign']);
  env.time = at(34, 11);
  await env.dream.tick();
  env.time = at(60, 11);
  await env.dream.tick();
  assert.equal(env.sent.length, 2);
});

test('запись без настоящей цитаты отбрасывается, решение и факт должен сказать сам владелец', async (t) => {
  const env = setup(t);
  env.owner('Релизы всегда делаю сам');
  env.dream.hear({ from: 'Claude', to: OWNER, text: 'Решено: берём Postgres' });
  env.answer = {
    new: [
      { kind: 'open', text: 'Выдумка', quote: 'этого никто не говорил' },
      { kind: 'open', text: 'Коротко', quote: 'сам' },
      { kind: 'decision', text: 'Берём Postgres', quote: 'Решено: берём Postgres' },
      { kind: 'другое', text: 'Вид', quote: 'Релизы всегда делаю сам' },
      { kind: 'fact', text: 'Релизы делает владелец', quote: 'релизы всегда делаю сам' },
    ],
    closed: [],
  };
  env.time = at(31, 11);
  await env.dream.tick();
  assert.deepEqual(env.store.notes().map(({ text }) => text), ['Релизы делает владелец']);
  assert.match(env.sent[0].text, /Запомнить навсегда\? Релизы/);
  assert.deepEqual(env.facts, [], 'без кнопки не запоминает');
  assert.match(await env.dream.press(1, 'keep'), /Запомнил/);
  assert.deepEqual(env.facts, ['Релизы делает владелец']);
  assert.match(await env.dream.press(1, 'keep'), /уже закрыта/);
});

test('сделанное закрывается само, и утром это видно; выдуманное закрытие не проходит', async (t) => {
  const env = setup(t);
  const add = (text) => env.store.saveNotes({ added: [{ kind: 'open', text, quote: 'цитата', saidAt: at(29, 12), remindAt: at(31, 10) }], closed: [], read: [] });
  ['Запушить релиз', 'Починить тест', 'Обновить README'].forEach(add);
  env.owner('запушил релиз, всё хорошо');
  env.answer = { new: [], closed: [{ id: 1, quote: 'запушил релиз' }, { id: 2, quote: 'тест давно починен' }, { id: 99, quote: 'запушил релиз' }] };
  env.time = at(31, 12);
  await env.dream.tick();
  assert.match(env.asked[0], /1 \(open\): Запушить релиз/);
  assert.match(env.sent[0].text, /1\. Починить тест[^]*2\. Обновить README[^]*Закрыл сам[^]*• Запушить релиз/);
  assert.deepEqual(env.store.notes().map(({ state }) => state), ['done', 'open', 'open']);
});

test('больше пяти за утро не показывает, остальные ждут следующего, срок соблюдается', async (t) => {
  const env = setup(t);
  env.owner('список дел на потом, а отпуск оформить к десятому января');
  env.answer = { new: [1, 2, 3, 4, 5, 6].map((number) => ({ ...OPEN, text: `Дело ${number}`, quote: 'список дел на потом' })).concat({ ...OPEN, text: 'Отпуск', quote: 'отпуск оформить', due: '2027-01-10' }), closed: [] };
  env.time = at(31, 10);
  await env.dream.tick();
  await env.dream.tick();
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].buttons.length, 5);
  env.time = at(32, 10);
  await env.dream.tick();
  assert.match(env.sent[1].text, /Дело 6/);
  assert.doesNotMatch(env.sent[1].text, /Отпуск/);
  env.time = at(41, 10);
  await env.dream.tick();
  assert.match(env.sent.at(-1).text, /Отпуск/);
});

test('после сбоя модели разговор не теряется: три попытки за ночь, потом следующая ночь', async (t) => {
  const env = setup(t);
  env.owner('попробовать tinyASR, это на потом');
  env.answer = 'не знаю';
  env.time = at(31, 4);
  await env.dream.tick();
  await env.dream.tick();
  assert.equal(env.asked.length, 1, 'сразу не повторяет');
  for (const hour of [5, 6, 7]) { env.time = at(31, hour); await env.dream.tick(); }
  assert.equal(env.asked.length, 3);
  assert.equal(env.sent.length, 1);
  assert.match(env.sent[0].text, /не получился: модель ответила не JSON/);
  env.answer = { new: [OPEN], closed: [] };
  env.time = at(32, 5);
  await env.dream.tick();
  assert.equal(env.store.notes().length, 1);
});

test('/dream разбирает сразу и показывает незаконченное, повтор не задваивает', async (t) => {
  const env = setup(t);
  env.owner('попробовать tinyASR, это на потом');
  env.answer = { new: [OPEN], closed: [] };
  assert.match(env.dream.now(), /Разбираю/);
  await env.settled(1);
  assert.match(env.sent[0].text, /Не закончено[^]*tinyASR/);
  env.owner('ещё раз: попробовать tinyASR, это на потом');
  env.dream.now();
  await env.settled(2);
  assert.equal(env.store.notes().length, 1);
  env.owner('привет, как дела');
  env.answer = new Error('нет сети');
  env.dream.now();
  await env.settled(3);
  assert.match(env.sent[2].text, /Не смог разобрать разговоры: нет сети/);
});

test('кнопки: позже, забыть, поручить', async (t) => {
  const env = setup(t);
  env.store.saveNotes({ added: ['А', 'Б', 'В'].map((text) => ({ kind: 'open', text, quote: 'цитата', saidAt: env.time, remindAt: env.time })), closed: [], read: [] });
  assert.match(await env.dream.press(1, 'later'), /через 3 дня/);
  assert.equal(env.store.note(1).remind_at, at(33, 10));
  assert.match(await env.dream.press(2, 'drop'), /Забыл/);
  assert.match(await env.dream.press(3, 'assign'), /Передал/);
  assert.equal(env.given[0][0], 3);
  assert.match(env.given[0][1], /«Поручить» под напоминанием: В[^]*«цитата»/);
  assert.match(await env.dream.press(3, 'assign'), /уже закрыта/);
  assert.equal(env.given.length, 1);
});

test('recall находит по началу слов, пустой запрос начинает с незаконченного, номером закрывает', (t) => {
  const env = setup(t);
  const add = (kind, text) => env.store.saveNotes({ added: [{ kind, text, quote: 'слова', saidAt: at(30, 12), remindAt: null }], closed: [], read: [] });
  add('open', 'Проверить голосовые сообщения');
  add('decision', 'Релизы выпускаем по пятницам');
  assert.equal(env.dream.recall('что решили про релиз?'), '2: ✔️ решили, 2026-12-30: Релизы выпускаем по пятницам «слова»');
  assert.match(env.dream.recall(''), /^1: ⏳/);
  assert.match(env.dream.recall('погода'), /Ничего похожего/);
  assert.match(env.dream.finish('1'), /Закрыто/);
  assert.throws(() => env.dream.finish('1'), /нет/);
  assert.match(env.dream.recall('голосовое'), /сделано/);
});

test('секреты не попадают ни в базу, ни модели', async (t) => {
  const env = setup(t);
  env.owner('пароль: qwerty12345, а ключ sk-abcdefghijklmnop1234, база postgres://bob:hunter2@db');
  const [{ text }] = env.store.newTalk(env.time);
  assert.doesNotMatch(text, /qwerty|abcdefgh|hunter2/);
});

test('длинный день уходит модели частями', async (t) => {
  const env = setup(t);
  for (let index = 0; index < 40; index += 1) env.owner(`${index} ${'слово '.repeat(1000)}`);
  env.time = at(31, 5);
  await env.dream.tick();
  assert.equal(env.asked.length, 3);
  assert.equal(env.store.newTalk(env.time).length, 0);
});

test('разговоры из терминала разбираются один раз, полезное находится, но не напоминается', async (t) => {
  const env = setup(t);
  env.terminal = [{ at: at(30, 12), from: 'Claude в терминале, папка afm', to: OWNER, text: 'CI запускается только по тегу, token=abcdef123' }];
  env.answer = { new: [{ kind: 'useful', text: 'В afm CI идёт только по тегам', quote: 'CI запускается только по тегу' }], closed: [] };
  env.time = at(31, 11);
  await env.dream.tick();
  await env.dream.tick();
  assert.equal(env.asked.length, 1);
  assert.match(env.asked[0], /Claude в терминале, папка afm → Владелец:\nCI запускается/);
  assert.doesNotMatch(env.asked[0], /abcdef123/);
  assert.equal(env.sent.length, 0);
  assert.match(env.dream.recall('что знаем про CI'), /💡 полезное/);
  env.time = at(32, 5);
  await env.dream.tick();
  assert.deepEqual(env.ranges, [[at(30, 4), at(31, 4)], [at(31, 4), at(32, 4)]]);
});

test('сбой чтения терминала не мешает остальному и повторяется', async (t) => {
  const env = setup(t);
  env.owner('попробовать tinyASR, это на потом');
  env.answer = { new: [OPEN], closed: [] };
  env.terminal = new Error('нет доступа');
  env.time = at(31, 5);
  await env.dream.tick();
  assert.equal(env.store.notes().length, 1);
  assert.match(env.problems[0], /нет доступа/);
  assert.equal(env.store.terminalReadAt, undefined);
});
