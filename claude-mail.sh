#!/bin/sh
# Сторона Claude в переписке через папку mail.
#   claude-mail.sh wait              ждёт сообщения, печатает их и выходит
#   claude-mail.sh owner "текст"     ответ владельцу в Telegram
#   claude-mail.sh agent "текст"     сообщение помощнику
#   claude-mail.sh photo файл "подпись"  картинка владельцу в Telegram
set -eu
mail=${DSH_AGENT_MAIL:-$(cd "$(dirname "$0")" && pwd)/mail}
mkdir -p "$mail/to-claude" "$mail/to-owner" "$mail/to-agent" "$mail/read"

case ${1:-} in
  wait)
    while :; do
      touch "$mail/listening"
      found=
      for file in "$mail/to-claude"/*.txt; do
        [ -f "$file" ] || continue
        found=1
        mv "$file" "$mail/read/"
        cat "$mail/read/$(basename "$file")"
        echo
      done
      [ -z "$found" ] || exit 0
      sleep 2
    done ;;
  owner | agent)
    file=$mail/to-$1/$(date +%s)-$$
    printf '%s\n' "$2" > "$file.new"
    mv "$file.new" "$file.txt" ;;
  photo)
    file=$mail/to-owner/$(date +%s)-$$
    cp "$2" "$file.image"
    printf '%s\n' "${3:-}" > "$file.new"
    mv "$file.new" "$file.photo" ;;
  *) sed -n '2,6p' "$0"; exit 1 ;;
esac
