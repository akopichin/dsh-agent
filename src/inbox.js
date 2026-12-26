import fs from 'node:fs';
import path from 'node:path';

const NAME_LIMIT = 100;

/** Сохраняет присланный владельцем файл в папку номер/имя и возвращает путь. Имя придумал не владелец, поэтому остаются только обычные знаки. */
export function keepFile(folder, id, name, data) {
  const safe = name.replaceAll(/[^\p{L}\p{M}\d._ -]/gu, '_').replace(/^[. ]+/, '').slice(-NAME_LIMIT) || 'file';
  const file = path.join(folder, String(id), safe);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}
