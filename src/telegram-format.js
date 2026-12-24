const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Блок занимает целые строки, незакрытый тянется до конца текста.
const CODE_BLOCK = /(^[ \t]*```[^`\n]*\n[\s\S]*?(?:^[ \t]*```[ \t]*$|(?![\s\S])))/m;
const INLINE_CODE = /(`{1,3}[^`\n]+`{1,3})/;

/** Разметка модели в том HTML, который понимает Telegram. Незнакомое остаётся текстом. */
export function toHtml(markdown) {
  return markdown
    .split(CODE_BLOCK)
    .map((part, index) => (index % 2 === 1 ? codeBlock(part) : inline(part)))
    .join('');
}

function codeBlock(part) {
  const code = part.replace(/^[^\n]*\n/, '').replace(/\n?[ \t]*```[ \t]*$/, '');
  return `<pre>${escapeHtml(code)}</pre>`;
}

function inline(part) {
  return part
    .split(INLINE_CODE)
    .map((piece, index) => (index % 2 === 1 ? `<code>${escapeHtml(piece.replace(/^`+|`+$/g, ''))}</code>` : emphasis(piece)))
    .join('');
}

function emphasis(piece) {
  return escapeHtml(piece)
    .replace(/^#{1,6} +(.+)$/gm, '<b>$1</b>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2">$1</a>');
}

/** Делит длинный текст по абзацам, иначе по строкам, иначе по длине. Блок кода закрывает и открывает заново. */
export function split(text, limit) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    const cut = cutPoint(rest, limit);
    let part = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).replace(/^ ?\n*/, '');
    if (part.split('```').length % 2 === 0) {
      part += '\n```';
      rest = `\`\`\`\n${rest}`;
    }
    parts.push(part);
  }
  if (rest.trim() !== '') parts.push(rest);
  return parts;
}

function cutPoint(text, limit) {
  for (const separator of ['\n\n', '\n', ' ']) {
    const at = text.lastIndexOf(separator, limit);
    if (at > limit / 2) return at;
  }
  return limit;
}
