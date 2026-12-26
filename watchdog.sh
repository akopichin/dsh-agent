#!/bin/sh
# Сторож DSH: launchd запускает его раз в минуту. Ставит и убирает его install-watchdog.sh.
# Плагин пишет heartbeat (отметка в мс, pid, приложение, сколько задач не закончено, файлы токена
# и чата, адрес Telegram), а когда его выключают как положено, создаёт closed.
# Файл restart означает, что владелец попросил перезапуск.
set -u
root=${1:-$HOME/.dsh-agent}
hang_checks=${2:-60}
state=$root/watchdog

[ -f "$root/heartbeat" ] || exit 0
{ read -r mark; read -r pid; read -r app; read -r unfinished; read -r token_file; read -r chat_file; read -r api; } < "$root/heartbeat"
[ -n "$app" ] || exit 0
mkdir -p "$state"
now=$(date +%s)
app_pattern=$(printf '%s' "$app" | sed 's/[][\.*^$+?(){}|]/\\&/g')

saved() { cat "$state/$1" 2>/dev/null; }

# Неотправленное ждёт следующей проверки. Токен идёт через stdin: в списке процессов его не видно.
send_waiting() {
  [ -f "$state/message" ] || return 0
  printf 'url = "%s/bot%s/sendMessage"\ndata-urlencode = "chat_id=%s"\n' "$api" "$(cat "$token_file")" "$(cat "$chat_file")" |
    curl -fsS -m 20 -o /dev/null -K - --data-urlencode "text@$state/message" 2> "$state/send-error" && rm -f "$state/message"
}

tell() {
  echo "$(date '+%F %T') $1" >> "$state/log"
  # Telegram не принимает длинные сообщения, поэтому ждут только последние.
  { tail -n 9 "$state/message" 2>/dev/null; echo "$1"; } > "$state/message.new"
  mv "$state/message.new" "$state/message"
  send_waiting
}

recent_starts() { saved starts | awk -v from=$((now - 3600)) '$1 > from'; }

# Не больше трёх раз в час. Дальше сторож молчит, пока DSH не проработает час без его помощи.
stop_if_too_often() {
  [ -f "$state/gave-up" ] && exit 0
  [ "$(recent_starts | grep -c .)" -lt 3 ] && return
  touch "$state/gave-up"
  tell "🆘 DSH падает снова и снова, больше его не поднимаю. $1"
  exit 0
}

start_dsh() {
  stop_if_too_often "$1"
  { recent_starts; echo "$now"; } > "$state/starts.new"
  mv "$state/starts.new" "$state/starts"
  open_dsh "$1"
}

open_dsh() {
  echo 0 > "$state/unchanged"
  if open -g "$app"; then tell "🔁 $1 Поднял его снова."; else tell "🆘 $1 Запустить его не получилось."; fi
  exit 0
}

# Закрывает DSH, только если его можно открыть снова.
restart_dsh() {
  stop_if_too_often "$1"
  kill_dsh
  start_dsh "$1"
}

kill_dsh() {
  echo "$mark" > "$state/restarted"
  pgrep -f "^$app_pattern/Contents/" | xargs kill -9
  sleep 2
}

# Помощника в DSH нет, сказать о закрытии некому. Когда помощник запустится, он удалит closed сам.
leave_alone() {
  touch "$root/closed"
  tell "$1"
  exit 0
}

rebooted() {
  boot=$(sysctl -n kern.boottime | sed 's/^{ sec = \([0-9]*\).*/\1/')
  [ "$boot" -gt "${mark%???}" ]
}

send_waiting

if ! pgrep -f "^$app_pattern/Contents/MacOS/" > /dev/null; then
  if rebooted; then
    [ "$unfinished" -gt 0 ] && start_dsh "Mac перезагрузился, а задачи не закончены."
  elif [ ! -f "$root/closed" ]; then
    start_dsh "DSH упал."
  fi
  exit 0
fi

# Плагин выключили в работающем DSH.
[ -f "$root/closed" ] && exit 0

# Владелец написал боту /restart. Это не падение, поэтому в счёт трёх запусков не идёт.
if [ -f "$root/restart" ]; then
  rm -f "$root/restart"
  kill_dsh
  open_dsh "Ты попросил перезапустить DSH."
fi

# Считает проверки, а не время: пока Mac спит, проверок нет.
if [ "$mark" = "$(saved mark)" ]; then unchanged=$(($(saved unchanged) + 1)); else unchanged=0; fi
echo "$mark" > "$state/mark"
echo "$unchanged" > "$state/unchanged"

# Плагины живут в отдельном процессе DSH. Окно остаётся открытым, даже когда этот процесс упал.
plugins=$(pgrep -f "^$app_pattern/Contents/.*dsh-desktop-host/lib/index\.js")

if [ "$mark" = "$(saved restarted)" ]; then
  [ "$unchanged" -ge 10 ] && leave_alone "🆘 DSH перезапущен, но помощник в нём не ожил. Больше его не трогаю, посмотри сам."
elif echo "$plugins" | grep -qx "$pid"; then
  [ "$unchanged" -ge "$hang_checks" ] && restart_dsh "DSH завис."
  [ "$unchanged" -eq 0 ] && [ -z "$(recent_starts)" ] && rm -f "$state/gave-up"
elif [ "$unchanged" -ge 3 ]; then
  [ -z "$plugins" ] && restart_dsh "DSH упал, осталось только окно."
  leave_alone "⚠️ DSH работает, но помощник в нём выключен. Сам я его не трогаю."
fi
exit 0
