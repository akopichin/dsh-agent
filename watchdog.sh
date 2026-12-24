#!/bin/sh
# Сторож DSH: launchd запускает его раз в минуту. Ставит и убирает его install-watchdog.sh.
# Плагин пишет heartbeat (отметка, pid, приложение, файлы токена и чата, адрес Telegram),
# а при обычном выходе closed (время, сколько задач не закончено).
set -u
root=${1:-$HOME/.dsh-agent}
hang_checks=${2:-60}
state=$root/watchdog

[ -f "$root/heartbeat" ] || exit 0
{ read -r mark; read -r _pid; read -r app; read -r token_file; read -r chat_file; read -r api; } < "$root/heartbeat"
[ -n "$app" ] || exit 0
mkdir -p "$state"
now=$(date +%s)

saved() { cat "$state/$1" 2>/dev/null; }

# Токен идёт через stdin: в списке процессов его не видно.
tell() {
  echo "$(date '+%F %T') $1" >> "$state/log"
  printf 'url = "%s/bot%s/sendMessage"\ndata-urlencode = "chat_id=%s"\n' "$api" "$(cat "$token_file")" "$(cat "$chat_file")" |
    curl -sS -m 20 --retry 3 -o /dev/null -K - --data-urlencode "text=$1" 2>> "$state/log"
}

# Не больше трёх раз в час, о четвёртом сообщает один раз.
start_dsh() {
  recent=$(saved starts | awk -v from=$((now - 3600)) '$1 > from')
  if [ "$(printf '%s\n' "$recent" | grep -c .)" -ge 3 ]; then
    [ -f "$state/gave-up" ] || tell "🆘 DSH падает снова и снова, больше трёх раз в час не поднимаю. $1"
    touch "$state/gave-up"
    exit 0
  fi
  rm -f "$state/gave-up"
  printf '%s\n%s\n' "$recent" "$now" | grep . > "$state/starts"
  echo 0 > "$state/unchanged"
  if open -g "$app"; then tell "🔁 $1 Поднял его снова."; else tell "🆘 $1 Запустить его не получилось."; fi
  exit 0
}

rebooted_since() {
  boot=$(sysctl -n kern.boottime | sed 's/^{ sec = \([0-9]*\).*/\1/')
  [ "$boot" -gt "$1" ]
}

if ! pgrep -f "^$app/Contents/MacOS/" > /dev/null; then
  [ -f "$root/closed" ] || start_dsh "DSH упал."
  { read -r closed_at; read -r unfinished; } < "$root/closed"
  if [ "$unfinished" -gt 0 ] && rebooted_since "$closed_at"; then start_dsh "Mac перезагрузился, а задачи не закончены."; fi
  exit 0
fi

# Плагин выключили в работающем DSH.
[ -f "$root/closed" ] && exit 0

# Считает проверки, а не время: пока Mac спит, проверок нет.
if [ "$mark" = "$(saved mark)" ]; then unchanged=$(($(saved unchanged) + 1)); else unchanged=0; fi
echo "$mark" > "$state/mark"
echo "$unchanged" > "$state/unchanged"

if [ "$mark" = "$(saved restarted)" ]; then
  [ "$unchanged" -eq 10 ] && tell "🆘 DSH перезапущен, но помощник в нём не ожил. Больше его не трогаю, посмотри сам."
elif [ "$unchanged" -ge "$hang_checks" ]; then
  echo "$mark" > "$state/restarted"
  pgrep -f "^$app/Contents/" | xargs kill -9
  sleep 2
  start_dsh "DSH завис."
fi
exit 0
