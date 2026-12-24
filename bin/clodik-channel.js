#!/usr/bin/env node
// Разговор с clodik из терминала: проверка канала без DSH.
import readline from 'node:readline';
import { parseArgs } from 'node:util';

import { ClodikChannel } from '../src/clodik-channel.js';

const { values } = parseArgs({
  options: { id: { type: 'string' }, cwd: { type: 'string', default: process.cwd() }, command: { type: 'string' } },
});
if (!values.id) {
  console.error('Использование: clodik-channel.js --id <id> [--cwd <папка>] [--command "<команда>"]');
  process.exit(2);
}

const channel = new ClodikChannel({ id: values.id, cwd: values.cwd, command: values.command?.split(' ') });
channel.on('restart', (attempt) => console.log(`[обрыв, поднимаю заново, попытка ${attempt}]`));
channel.on('message', (text) => console.log(`\n${text}\n[сообщение после фоновой команды]`));
channel.on('stopped', () => console.log('[контейнер остановлен, подниму со следующей репликой]'));
channel.on('waiting', (reason) => console.log(`[нет ответа от Claude, жду: ${reason}]`));
channel.on('update', (update) => {
  if (update.sessionUpdate === 'tool_call') console.log(`[${update.title}]`);
});

async function show(turn) {
  try {
    const answer = await turn;
    if (answer) console.log(`\n${answer.text}\n[${answer.stopReason}]`);
  } catch (error) {
    console.error(`[ошибка] ${error.message}`);
  }
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const text = line.trim();
  if (text === '/exit') input.close();
  else if (text === '/stop') channel.interrupt();
  else if (text && channel.busy) show(channel.steer(text).then(() => console.log('[дописано на ходу]')));
  else if (text) {
    console.log('[работаю]');
    show(channel.ask(text));
  }
});
input.on('close', async () => {
  await channel.close();
  process.exit();
});

await show(channel.resumePending());
console.log('Пиши реплику. /stop прерывает, /exit закрывает.');
