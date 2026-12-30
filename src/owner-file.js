import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Файл уходит на серверы Telegram, поэтому ключи и настройки туда случайно попасть не должны.
const SECRET_NAME = /^\.env|^id_(rsa|ed25519|ecdsa)|secrets?\.|\.(pem|key|p12|pfx|keychain-db)$/i;

/** Что DSH сам кладёт в свою скрытую папку: скриншоты, вложения разговоров и готовые документы Office. */
const DSH_OUTPUT = ['attachments', 'cache/attachments', 'office-kit/outputs'];

/** Полный путь файла, который можно отправить владельцу. folder: от неё считается относительный путь, data: папка данных задач. */
export function ownerFile(name, { folder, data, home = os.homedir(), dsh = process.env.DSH_HOME || path.join(home, '.dsh') }) {
  const asked = path.resolve(folder, name.replace(/^~(?=\/)/, home));
  if (!fs.existsSync(asked)) throw new Error(`Файла нет: ${asked}`);
  const file = fs.realpathSync(asked);
  if (!fs.statSync(file).isFile()) throw new Error('Это не файл. Папку сначала упакуй в архив.');
  const [top] = path.relative(fs.realpathSync(home), file).split(path.sep);
  const hidden = top !== '..' && (top.startsWith('.') || top === 'Library');
  const own = [data, ...DSH_OUTPUT.map((name) => path.join(dsh, name))]
    .some((allowed) => fs.existsSync(allowed) && file.startsWith(fs.realpathSync(allowed) + path.sep));
  if ((hidden && !own) || SECRET_NAME.test(path.basename(file))) throw new Error('В этом файле могут быть ключи или настройки, в Telegram такие не отправляются.');
  return file;
}
