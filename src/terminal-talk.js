import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { OWNER } from './claude-journal.js';

// Файлы бывают в сотни мегабайт: разбираются только строки, где может быть нужное.
const USEFUL = /"kind":\s*"human"|"stop_reason":\s*"end_turn"/;
const PASTED = /<pasted_content\b[^>]*>[^]*?<\/pasted_content[^>]*>/g;

/**
 * Разговоры владельца с Claude Code в терминале за время after < t <= before.
 * Берутся только набранные им сообщения и последние слова каждого ответа. Запуски без человека (afm, clodik) пропускаются.
 */
export async function terminalTalk(folder, after, before) {
  const messages = new Map();
  for (const file of sessionsOf(folder, after)) {
    for await (const line of createInterface({ input: fs.createReadStream(file) })) {
      const message = USEFUL.test(line) ? parse(line) : undefined;
      // Продолженный разговор повторяет прежние сообщения в новом файле.
      if (message && message.at > after && message.at <= before) messages.set(message.id, message);
    }
  }
  return [...messages.values()].sort((a, b) => a.at - b.at);
}

function sessionsOf(folder, after) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap(({ name }) => {
    const project = path.join(folder, name);
    return fs.readdirSync(project).filter((file) => file.endsWith('.jsonl')).map((file) => path.join(project, file));
  }).filter((file) => fs.statSync(file).mtimeMs > after);
}

function parse(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    // Последняя строка может быть ещё не дописана.
    return undefined;
  }
  const { type, message, attachment, entrypoint, isSidechain, isMeta } = record;
  if (entrypoint !== 'cli' || isSidechain || isMeta) return undefined;
  const at = Date.parse(record.timestamp);
  const claude = `Claude в терминале, папка ${(record.cwd ?? '').replace(os.homedir(), '~')}`;
  if (type === 'assistant' && message?.stop_reason === 'end_turn') return said(record.uuid, at, claude, OWNER, textOf(message.content));
  if (type === 'user' && record.origin?.kind === 'human') return said(record.uuid, at, OWNER, claude, ownWords(message.content));
  // Набранное, пока Claude работал.
  if (attachment?.type === 'queued_command' && attachment.origin?.kind === 'human') return said(attachment.source_uuid ?? record.uuid, at, OWNER, claude, ownWords(attachment.prompt));
  return undefined;
}

const said = (id, at, from, to, text) => (text === '' ? undefined : { id, at, from, to, text });

const textOf = (content) => (typeof content === 'string' ? content : content.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n\n')).trim();

/** Вставленное написал не владелец, а строки с < в начале добавляет сам Claude Code. */
function ownWords(content) {
  const text = textOf(content).replaceAll(PASTED, '[вставленный текст]').trim();
  return text.startsWith('<') ? '' : text;
}
