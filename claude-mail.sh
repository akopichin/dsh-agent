#!/bin/sh
# Сторона Claude в переписке через папку mail.
#   claude-mail.sh wait              ждёт сообщения, печатает их и выходит
#   claude-mail.sh owner "текст"     ответ владельцу в Telegram
#   claude-mail.sh agents            кто сейчас работает и под каким номером
#   claude-mail.sh agent "текст"     сообщение помощнику, владелец разрешает кнопкой
#   claude-mail.sh agent 3 "текст"   сообщение агенту №3, владелец разрешает кнопкой
#                                    ответ того и другого придёт в wait
#   claude-mail.sh file файл "подпись"  файл, картинка или видео владельцу, до 50 МБ
#   claude-mail.sh run папка "команда"  выполнить на Mac, когда владелец нажмёт кнопку; итог придёт в wait
set -eu
mail=${DSH_AGENT_MAIL:-$(cd "$(dirname "$0")" && pwd)/mail}
mkdir -p "$mail/to-claude" "$mail/to-owner" "$mail/to-agent" "$mail/to-mac" "$mail/read"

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
  agents) cat "$mail/agents.txt" ;;
  agent)
    [ $# -ge 3 ] || set -- agent main "${2:?нужен текст}"
    file=$mail/to-agent/$(date +%s)-$$
    printf '%s\n%s\n' "$2" "$3" > "$file.new"
    mv "$file.new" "$file.txt" ;;
  owner)
    file=$mail/to-owner/$(date +%s)-$$
    printf '%s\n' "$2" > "$file.new"
    mv "$file.new" "$file.txt" ;;
  run)
    file=$mail/to-mac/$(date +%s)-$$
    printf '%s\n%s\n' "$2" "$3" > "$file.new"
    mv "$file.new" "$file.txt" ;;
  file)
    file=$mail/to-owner/$(date +%s)-$$
    mkdir "$file.file"
    cp "$2" "$file.file/"
    printf '%s\n' "${3:-}" > "$file.new"
    mv "$file.new" "$file.caption" ;;
  *) sed -n '2,11p' "$0"; exit 1 ;;
esac
