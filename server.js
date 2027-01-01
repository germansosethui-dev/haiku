// Telegram Mini App с играми. Без зависимостей, нужен Node 18+.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const TOKEN = process.env.BOT_TOKEN;
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL; // публичный https-адрес этого сервера
const PORT = process.env.PORT || 3000;
if (!TOKEN) { console.error('Задайте BOT_TOKEN'); process.exit(1); }

// ---------- хранилище (для продакшена замените на базу данных) ----------
const DB = path.join(__dirname, 'db.json');
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { users: {}, payments: {} };
const save = () => fs.writeFileSync(DB, JSON.stringify(db));
const user = id => db.users[id] ||= { coins: START, bonusAt: 0, skins: ['classic'], skin: 'classic', round: null, wins: 0, losses: 0 };

// ---------- экономика: монеты бесплатные, их нельзя купить или вывести ----------
const ENTRY = 10, START = 500, BONUS = 500, DAY = 86400000, MAX_BET = 1e9;
// админы: OWNER_ID и, по желанию, ADMIN_IDS через запятую. Они могут брать xanax без ограничений.
const ADMINS = new Set(`${process.env.OWNER_ID || ''},${process.env.ADMIN_IDS || ''}`.split(',').map(x => x.trim()).filter(Boolean));
function stake(u, bet) {
  if (!Number.isSafeInteger(bet) || bet < 1 || bet > MAX_BET) throw new Error('Недопустимая ставка');
  if (u.coins < bet) throw new Error('Не хватает xanax, дождитесь бонуса');
  u.coins -= bet;
}
const REWARDS = {               // [минимальный результат, награда], от большего к меньшему
  basketball: [[5, 35], [4, 20], [3, 10], [2, 5]],
  bowling:    [[10, 30], [9, 15], [8, 10]],
  g2048:      [[10000, 30], [5000, 20], [2500, 10]],
};
const MAX = { basketball: 5, bowling: 10, g2048: 200000 };
const MIN_MS = { basketball: 3000, bowling: 500, g2048: 3000 };
const TAKE = 10000;   // сколько xanax админ берёт за раз
// ---------- Telegram ----------
async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description}`);
  return j.result;
}

// проверка подписи initData: без неё любой мог бы выдать себя за другого игрока
function auth(initData) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash'); p.delete('hash');
  const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const sign = crypto.createHmac('sha256', key).update(check).digest('hex');
  if (sign !== hash || Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
  return JSON.parse(p.get('user'));
}

const profile = u => ({ admin: !!u.admin, bonusIn: Math.max(0, (u.bonusAt || 0) + DAY - Date.now()), coins: u.coins, skins: u.skins, skin: u.skin, wins: u.wins, losses: u.losses, entry: ENTRY });

function settle(u, reward, bet) {
  u.coins += reward;
  reward > bet ? u.wins++ : reward < bet ? u.losses++ : 0;
}

const api = {
  me: u => profile(u),
  top(u, { game }) {
    if (game !== 'coins' && !Object.hasOwn(REWARDS, game)) throw new Error('Нет такой игры');
    const val = x => game === 'coins' ? x.coins : x.best?.[game];
    const all = Object.values(db.users).filter(x => Number.isInteger(val(x))).sort((a, b) => val(b) - val(a));
    return { rows: all.slice(0, 20).map(x => ({ name: x.name || 'Игрок', v: val(x), me: x === u })),
      place: all.indexOf(u) + 1, mine: val(u) ?? null, players: all.length };
  },
  players(u) {
    if (!u.admin) throw new Error('Только для админов');
    return { rows: Object.entries(db.users).map(([id, x]) => ({ id, name: x.name || 'Игрок', coins: x.coins })).slice(-100).reverse() };
  },
  async give(u, { id, amount }) {
    if (!u.admin) throw new Error('Только для админов');
    if (typeof id !== 'string' || !/^\d{3,15}$/.test(id)) throw new Error('Неверный ID');
    if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > MAX_BET) throw new Error('Неверная сумма');
    const to = user(id);
    to.coins = Math.max(0, to.coins + amount);
    if (amount > 0) await tg('sendMessage', { chat_id: Number(id), text: `🎁 Вам начислено ${amount} xanax` }).catch(() => {});
    return { ...profile(u), given: { name: to.name || id, coins: to.coins } };
  },
  take(u) {
    if (!u.admin) throw new Error('Только для админов');
    u.coins = Math.min(1e12, u.coins + TAKE); return profile(u);
  },
  bonus(u) {
    if (Date.now() - (u.bonusAt || 0) < DAY) throw new Error('Бонус доступен раз в 24 часа');
    u.bonusAt = Date.now(); u.coins += BONUS; return profile(u);
  },
  dice(u, { bet }) {   // кости бросает сервер, шансы у игрока и бота одинаковые
    stake(u, bet);
    const roll = () => [crypto.randomInt(1, 7), crypto.randomInt(1, 7)];
    const me = roll(), bot = roll(), d = me[0] + me[1] - bot[0] - bot[1];
    const reward = d > 0 ? bet * 2 : 0;
    settle(u, reward, bet);
    return { ...profile(u), me, bot, reward };
  },
  slots(u, { bet }) {
    stake(u, bet);
    const weights = [30, 25, 20, 13, 8, 4], three = [8, 12, 18, 40, 100, 500], two = [0, .5, .5, 1, 2, 5];
    const spin = () => { let r = crypto.randomInt(100), i = 0; while (r >= weights[i]) r -= weights[i++]; return i; };
    const reels = [spin(), spin(), spin()], [a, b, c] = reels;
    const mult = a === b && b === c ? three[a] : a === b || a === c ? two[a] : b === c ? two[b] : 0;
    const reward = Math.floor(bet * mult);
    settle(u, reward, bet);
    return { ...profile(u), reels, reward };
  },
  roulette(u, { bet, pick }) {
    const reds = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
    const rules = { red: [n => reds.includes(n), 2], black: [n => n && !reds.includes(n), 2], even: [n => n && n % 2 === 0, 2],
      odd: [n => n % 2 === 1, 2], third: [n => n >= 1 && n <= 12, 3], zero: [n => n === 0, 36] };
    if (!Object.hasOwn(rules, pick)) throw new Error('Нет такой ставки');
    stake(u, bet);
    const number = crypto.randomInt(37), reward = rules[pick][0](number) ? bet * rules[pick][1] : 0;
    settle(u, reward, bet);
    return { ...profile(u), number, reward };
  },
  // ракета: точка взрыва и время хранятся на сервере, клиент их не знает
  crashStart(u, { bet }) {
    if (u.crash) settle(u, 0, u.crash.bet);
    u.crash = null;
    stake(u, bet);
    const point = Math.min(100, Math.max(1, Math.floor(96 / (1 - crypto.randomInt(1e9) / 1e9)) / 100));
    u.crash = { id: crypto.randomUUID(), bet, point, at: Date.now() };
    return { ...profile(u), id: u.crash.id };
  },
  crashPoll(u, { id }) {
    const c = u.crash;
    if (!c || c.id !== id) throw new Error('Раунд завершён');
    if (Math.exp(.16 * (Date.now() - c.at) / 1000) < c.point) return { crashed: false };
    u.crash = null; settle(u, 0, c.bet);
    return { ...profile(u), crashed: true, point: c.point };
  },
  crashOut(u, { id }) {
    const c = u.crash;
    if (!c || c.id !== id) throw new Error('Раунд завершён');
    const m = Math.floor(Math.exp(.16 * (Date.now() - c.at) / 1000) * 100) / 100;
    const crashed = m >= c.point, reward = crashed ? 0 : Math.floor(c.bet * m);
    u.crash = null; settle(u, reward, c.bet);
    return { ...profile(u), crashed, point: c.point, m, reward };
  },
  start(u, { game, bet }) {
    if (!Object.hasOwn(REWARDS, game)) throw new Error('Нет такой игры');
    stake(u, bet);
    u.round = { id: crypto.randomUUID(), game, bet, at: Date.now() };
    return { ...profile(u), round: u.round.id };
  },
  finish(u, { round, score }) {
    const r = u.round;
    if (!r || r.id !== round) throw new Error('Раунд не найден');
    if (!Number.isInteger(score) || score < 0 || score > MAX[r.game] || Date.now() - r.at < MIN_MS[r.game])
      throw new Error('Некорректный результат');
    u.round = null;   // раунд засчитывается один раз
    u.best ||= {}; u.best[r.game] = Math.max(u.best[r.game] || 0, score);
    const reward = (REWARDS[r.game].find(([min]) => score >= min) || [0, 0])[1] * r.bet / ENTRY | 0;
    settle(u, reward, r.bet);
    return { ...profile(u), reward };
  },
};

http.createServer(async (req, res) => {
  const send = (code, data, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  if (req.method === 'GET' && req.url.split('?')[0] === '/')
    return send(200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html');
  const name = req.url.slice(5);
  if (req.method !== 'POST' || !req.url.startsWith('/api/') || !Object.hasOwn(api, name)) return send(404, { error: 'not found' });
  try {
    let raw = '';
    for await (const c of req) { raw += c; if (raw.length > 10000) throw new Error('Слишком большой запрос'); }
    const body = JSON.parse(raw || '{}');
    const tgUser = auth(body.initData);
    if (!tgUser) return send(401, { error: 'Откройте игру из Telegram' });
    const u = user(tgUser.id);
    u.admin = ADMINS.has(String(tgUser.id));
    u.name = String(tgUser.first_name || 'Игрок').slice(0, 24);
    const result = await api[name](u, body, tgUser);
    save(); send(200, result);
  } catch (e) { send(400, { error: e.message }); }
}).listen(PORT, () => console.log('Сервер на порту ' + PORT));

// ---------- бот (long polling) ----------
async function onUpdate(up) {
  const m = up.message;
  if (!m) return;
  if (m.text?.startsWith('/start'))
    return tg('sendMessage', { chat_id: m.chat.id, text: '🎰 Играйте на ксанаксы (xanax), ловите удачу и поднимайтесь на вершину топа!',
      reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] } });
}

(async function poll(offset = 0) {
  if (process.env.NO_POLL) return;
  try {
    for (const up of await tg('getUpdates', { offset, timeout: 30 })) {
      offset = up.update_id + 1;
      await onUpdate(up).catch(e => console.error(e.message));
    }
  } catch (e) { console.error(e.message); await new Promise(r => setTimeout(r, 3000)); }
  setImmediate(poll, offset);
})();
