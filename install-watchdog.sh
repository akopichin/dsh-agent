#!/bin/sh
# Ставит сторожа DSH в launchd. Убрать: ./install-watchdog.sh remove
set -eu
[ "$(uname)" = Darwin ] || { echo "Запусти в обычном терминале Mac"; exit 1; }
label=dsh-agent.watchdog
here=$(cd "$(dirname "$0")" && pwd)
plist=$HOME/Library/LaunchAgents/$label.plist
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
if [ "${1:-}" = remove ]; then rm -f "$plist"; echo "Сторож убран."; exit; fi
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.dsh-agent/watchdog"
cat > "$plist" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$label</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>$here/watchdog.sh</string></array>
<key>StartInterval</key><integer>60</integer>
<key>RunAtLoad</key><true/>
<key>StandardErrorPath</key><string>$HOME/.dsh-agent/watchdog/log</string>
</dict></plist>
XML
launchctl bootstrap "gui/$(id -u)" "$plist"
[ -f "$HOME/.dsh-agent/heartbeat" ] || echo "Отметки помощника ещё нет: перезапусти DSH, чтобы он взял новую версию плагина."
echo "Сторож работает. Журнал: ~/.dsh-agent/watchdog/log"
