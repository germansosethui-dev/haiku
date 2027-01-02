#!/data/data/com.termux/files/usr/bin/bash
# Запуск игрового бота на Android в Termux: сервер + бесплатный https-туннель по SSH.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
if [ ! -f .env ]; then
  [ -t 0 ] || { echo "Сначала запустите вручную: bash start.sh"; exit 1; }
  read -rp "Токен бота из @BotFather: " TOKEN
  read -rp "Ваш Telegram ID (админ): " OWNER
  printf 'BOT_TOKEN=%q\nOWNER_ID=%q\n' "$TOKEN" "$OWNER" > .env
  chmod 600 .env
fi
set -a; . ./.env; set +a
command -v termux-wake-lock >/dev/null && termux-wake-lock   # чтобы телефон не усыплял сервер

# автозапуск после перезагрузки (нужно приложение Termux:Boot)
mkdir -p "$HOME/.termux/boot"
printf '#!/data/data/com.termux/files/usr/bin/sh\nexec bash %q > %q 2>&1\n' "$PWD/start.sh" "$PWD/games.log" > "$HOME/.termux/boot/games"
chmod +x "$HOME/.termux/boot/games"

command -v ssh >/dev/null || pkg install -y openssh || exit 1
mkdir -p "$HOME/.ssh"
[ -f "$HOME/.ssh/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$HOME/.ssh/id_ed25519"
# если сервис спросит пароль, отвечаем пустой строкой
printf '#!%s\necho\n' "$(command -v sh)" > .askpass; chmod 700 .askpass
export SSH_ASKPASS="$PWD/.askpass" SSH_ASKPASS_REQUIRE=force
rm -f .stdin; mkfifo .stdin; exec 9<>.stdin     # чтобы ssh не закрывался сразу

OPTS=(-T -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o ConnectTimeout=20)
start_tunnel() {
  case $1 in
    localhost.run) ssh "${OPTS[@]}" -R 80:127.0.0.1:3000 nokey@localhost.run <&9 > tunnel.log 2>&1 & ;;
    pinggy)        ssh "${OPTS[@]}" -p 443 -R 0:127.0.0.1:3000 free@a.pinggy.io <&9 > tunnel.log 2>&1 & ;;
  esac
  TUNNEL=$!
}
address() { grep -oE 'https://[a-z0-9.-]+\.(lhr\.life|pinggy\.link|pinggy\.net|pinggy-free\.link)' tunnel.log | tail -1; }

TUNNEL=; SERVER=
stop() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; [ -n "$TUNNEL" ] && kill "$TUNNEL" 2>/dev/null; SERVER=; TUNNEL=; }
trap 'stop; exit 0' INT TERM
while true; do
  for service in localhost.run pinggy; do    # pinggy идёт по порту 443, но бесплатно живёт 60 минут
    echo "Подключаюсь к $service..."
    : > tunnel.log
    start_tunnel "$service"
    URL=
    for _ in $(seq 40); do
      URL=$(address); [ -n "$URL" ] && break
      kill -0 "$TUNNEL" 2>/dev/null || break
      sleep 1
    done
    if [ -z "$URL" ]; then
      echo "$service не подключился:"; tail -n 3 tunnel.log
      stop; continue
    fi
    CURRENT=
    while kill -0 "$TUNNEL" 2>/dev/null; do
      URL=$(address)
      if [ "$URL" != "$CURRENT" ] || ! kill -0 "$SERVER" 2>/dev/null; then   # новый адрес: перезапускаем сервер
        [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null && wait "$SERVER" 2>/dev/null
        CURRENT=$URL
        echo "Адрес игры: $URL"
        APP_URL="$URL" PORT=3000 node server.js &
        SERVER=$!
      fi
      sleep 5
    done
    echo "Туннель отключился, подключаюсь заново."
    stop
    break
  done
  sleep 10
done
