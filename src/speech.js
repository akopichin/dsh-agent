import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TIMEOUT_MS = 5 * 60_000;

/** Переводит голосовое в текст на этой машине: ffmpeg готовит звук, whisper.cpp распознаёт. */
export async function transcribe(audio, { model, signal }) {
  await fs.access(model).catch(() => { throw new Error('распознавание не установлено, запусти install-voice.sh'); });
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agent-voice-'));
  const source = path.join(folder, 'source');
  const wav = path.join(folder, 'voice.wav');
  try {
    await fs.writeFile(source, audio);
    await execute('ffmpeg', ['-loglevel', 'error', '-i', source, '-ar', '16000', '-ac', '1', wav], signal);
    const text = await execute('whisper-cli', ['-m', model, '-f', wav, '-l', 'auto', '-nt', '-np'], signal);
    return text.trim();
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

async function execute(command, args, signal) {
  try {
    const { stdout } = await run(command, args, { signal, timeout: TIMEOUT_MS });
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`не найдена программа ${command}, запусти install-voice.sh`);
    if (error.killed) throw new Error(`${command} не уложился в 5 минут`);
    throw new Error(`${command}: ${error.stderr?.trim().split('\n').at(-1) || error.message}`);
  }
}
