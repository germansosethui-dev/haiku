# Игровой Mini App для Telegram

Игры: банк, ракета, рулетка (общие онлайн-раунды), слоты, баскетбол, боулинг, кубики.
Валюта (xanax) игровая: её можно купить за Telegram Stars (1 звезда = 100 xanax) и обменять обратно (200 xanax = 1 ⭐). Вывод от 10 ⭐ по заявке, админ переводит вручную.
Данные сохраняются в SQLite (`games.db`, Node 22+) или, если заданы `TURSO_URL` и `TURSO_TOKEN`, в облачной базе Turso.

На Render: задайте BOT_TOKEN, OWNER_ID, TURSO_URL, TURSO_TOKEN.

## Запуск на Android (Termux из F-Droid)

    pkg update -y && pkg upgrade -y
    pkg install -y git nodejs-lts openssh
    git clone https://github.com/germansosethui-dev/haiku
    cd haiku && bash start.sh

Обновление: `cd ~/haiku && git pull`, затем перезапустить `bash start.sh`.

Переменные: BOT_TOKEN, OWNER_ID (админ), ADMIN_IDS (доп. админы через запятую).
