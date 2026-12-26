import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Файл уходит на серверы Telegram, поэтому ключи и настройки туда случайно попасть не должны.
const SECRET_NAME = /^\.env|^id_(rsa|ed25519|ecdsa)|secrets?\.|\.(pem|key|p12|pfx|keychain-db)$/i;

/** Полный путь файла, который можно отправить владельцу. folder: от неё считается относительный путь, data: папка данных задач. */
export function ownerFile(name, { folder, data, home = os.homedir() }) {
  const asked = path.resolve(folder, name.replace(/^~(?=\/)/, home));
  if (!fs.existsSync(asked)) throw new Error(`Файла нет: ${asked}`);
  const file = fs.realpathSync(asked);
  if (!fs.statSync(file).isFile()) throw new Error('Это не файл. Папку сначала упакуй в архив.');
  const [top] = path.relative(fs.realpathSync(home), file).split(path.sep);
  const hidden = top !== '..' && (top.startsWith('.') || top === 'Library');
  const own = fs.existsSync(data) && file.startsWith(fs.realpathSync(data) + path.sep);
  if ((hidden && !own) || SECRET_NAME.test(path.basename(file))) throw new Error('В этом файле могут быть ключи или настройки, в Telegram такие не отправляются.');
  return file;
}
