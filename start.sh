#!/data/data/com.termux/files/usr/bin/bash
# Запуск игрового бота на Android в Termux: сервер + бесплатный https-туннель Cloudflare.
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

TUNNEL=; SERVER=
stop() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; [ -n "$TUNNEL" ] && kill "$TUNNEL" 2>/dev/null; }
trap 'stop; exit 0' INT TERM
while true; do
  : > tunnel.log
  cloudflared tunnel --no-autoupdate --protocol http2 --url http://127.0.0.1:3000 > tunnel.log 2>&1 &
  TUNNEL=$!
  URL=
  for _ in $(seq 60); do
    URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' tunnel.log | grep -v '//api\.' | head -1)
    [ -n "$URL" ] && break
    sleep 1
  done
  if [ -n "$URL" ]; then
    echo "Адрес игры: $URL"
    APP_URL="$URL" PORT=3000 node server.js &
    SERVER=$!
    wait -n "$SERVER" "$TUNNEL"   # если что-то упало, перезапускаем оба
  else
    echo "Туннель не поднялся, подробности в tunnel.log. Повтор через 10 секунд."
  fi
  stop; SERVER=; TUNNEL=
  sleep 10
done
