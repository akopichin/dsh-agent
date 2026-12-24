import fs from 'node:fs';

/** Значение по умолчанию, пока файла нет. Повреждённый файл остаётся ошибкой. */
export function readJson(file, fallback) {
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    if (error.code === 'ENOENT') return { ...fallback };
    throw error;
  }
}

/** Прерванная запись не портит прежний файл. */
export function writeJson(file, value) {
  const draft = `${file}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(value, null, 2));
  fs.renameSync(draft, file);
}
