import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { ownerFile } from '../src/owner-file.js';

test('владельцу уходят его файлы, а ключи и скрытые папки нет', (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const put = (name) => { const file = path.join(home, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); return file; };
  const find = (name) => ownerFile(name, { folder: path.join(home, 'work/afm'), data: path.join(home, '.dsh-agent/tasks'), home });

  const report = put('work/afm/.worktrees/a/отчёт.pdf');
  const log = put('.dsh-agent/tasks/t1/commands/1.log');
  assert.equal(find('.worktrees/a/отчёт.pdf'), report);
  assert.equal(find('~/work/afm/.worktrees/a/отчёт.pdf'), report);
  assert.equal(find(log), log);

  for (const name of ['.ssh/config', '.afm/secrets/bot', '.dsh-agent/state.db', 'Library/a.txt', 'work/afm/.env.local', 'work/afm/secrets.env', 'work/afm/server.pem']) {
    assert.throws(() => find(put(name)), /ключи или настройки/, name);
  }
  fs.symlinkSync(path.join(home, '.ssh/config'), path.join(home, 'work/afm/безобидный.txt'));
  assert.throws(() => find('безобидный.txt'), /ключи или настройки/);
  assert.throws(() => find('нет.txt'), /Файла нет/);
  assert.throws(() => find('.worktrees'), /упакуй в архив/);
});
