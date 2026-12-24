import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Mailbox } from '../src/mailbox.js';

const SCRIPT = fileURLToPath(new URL('../claude-mail.sh', import.meta.url));

test('переписка с Claude идёт в обе стороны, без сети ответ не теряется', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-'));
  const owner = [];
  const agent = [];
  let online = false;
  const mailbox = new Mailbox({
    folder,
    toOwner: async (text) => { if (!online) throw new Error('нет сети'); owner.push(text); },
    toAgent: (text) => agent.push(text),
    pollMs: 5,
  });
  t.after(() => { mailbox.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const claude = (...args) => execFileSync('sh', [SCRIPT, ...args], { env: { ...process.env, DSH_AGENT_MAIL: folder }, encoding: 'utf8' });

  assert.throws(() => mailbox.send(undefined), /напиши текст/);
  assert.match(mailbox.send('первое'), /не слушает/);
  mailbox.send('второе "$HOME"\nстрока');
  assert.equal(claude('wait'), 'первое\nвторое "$HOME"\nстрока\n');
  assert.match(mailbox.send('ещё'), /Передал/);

  claude('owner', 'ран закончен');
  await sleep(40);
  assert.deepEqual(owner, []);
  online = true;
  claude('agent', 'ветка готова');
  await sleep(60);
  assert.deepEqual([owner, agent], [['ран закончен'], ['ветка готова']]);
});
