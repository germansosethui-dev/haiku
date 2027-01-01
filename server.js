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
// админы: OWNER_ID и, по желанию, ADMIN_IDS через запятую. Они могут брать фишки без ограничений.
const ADMINS = new Set(`${process.env.OWNER_ID || ''},${process.env.ADMIN_IDS || ''}`.split(',').map(x => x.trim()).filter(Boolean));
function stake(u, bet) {
  if (!Number.isSafeInteger(bet) || bet < 1 || bet > MAX_BET) throw new Error('Недопустимая ставка');
  if (u.coins < bet) throw new Error('Не хватает фишек, дождитесь бонуса');
  u.coins -= bet;
}
const REWARDS = {               // [минимальный результат, награда], от большего к меньшему
  basketball: [[5, 35], [4, 20], [3, 10], [2, 5]],
  bowling:    [[10, 30], [9, 15], [8, 10]],
  tetris:     [[3000, 30], [1500, 20], [700, 10]],
  g2048:      [[10000, 30], [5000, 20], [2500, 10]],
  snake:      [[40, 30], [28, 20], [16, 10]],
};
const MAX = { basketball: 5, bowling: 10, tetris: 200000, g2048: 200000, snake: 400 };
const MIN_MS = { basketball: 3000, bowling: 500, tetris: 3000, g2048: 3000, snake: 1500 };
const TAKE = 10000;   // сколько фишек админ берёт за раз
const SKINS = { neon: { title: 'Неоновая тема', price: 25 }, gold: { title: 'Золотая тема', price: 50 } };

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

const profile = u => ({ admin: !!u.admin, bonusIn: Math.max(0, (u.bonusAt || 0) + DAY - Date.now()), coins: u.coins, skins: u.skins, skin: u.skin, wins: u.wins, losses: u.losses, shop: SKINS, entry: ENTRY });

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
    if (amount > 0) await tg('sendMessage', { chat_id: Number(id), text: `🎁 Вам начислено ${amount} фишек` }).catch(() => {});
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
  select(u, { skin }) {
    if (!u.skins.includes(skin)) throw new Error('Тема не куплена');
    u.skin = skin; return profile(u);
  },
  async buy(u, { skin }, tgUser) {
    if (!Object.hasOwn(SKINS, skin) || u.skins.includes(skin)) throw new Error('Недоступно');
    const s = SKINS[skin];
    return { link: await tg('createInvoiceLink', {
      title: s.title, description: 'Оформление игр. На шансы и монеты не влияет.',
      payload: `${tgUser.id}:${skin}`, currency: 'XTR', prices: [{ label: s.title, amount: s.price }] }) };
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
  if (up.pre_checkout_query) {
    const q = up.pre_checkout_query, [id, skin] = q.invoice_payload.split(':');
    const ok = Number(id) === q.from.id && Object.hasOwn(SKINS, skin) && q.total_amount === SKINS[skin].price
      && !user(id).skins.includes(skin);
    return tg('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok, ...(!ok && { error_message: 'Покупка недоступна' }) });
  }
  const m = up.message;
  if (!m) return;
  if (m.successful_payment) {
    const pay = m.successful_payment, [id, skin] = pay.invoice_payload.split(':');
    const u = user(id);
    if (!u.skins.includes(skin)) u.skins.push(skin);
    u.skin = skin;
    db.payments[pay.telegram_payment_charge_id] = { id, skin, stars: pay.total_amount, at: Date.now() };
    save();
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Спасибо! Тема открыта.' });
  }
  if (m.text?.startsWith('/paysupport'))
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Опишите проблему с оплатой в ответном сообщении: ' + (process.env.SUPPORT || '@ваш_аккаунт') });
  if (m.text?.startsWith('/start'))
    return tg('sendMessage', { chat_id: m.chat.id, text: '🎰 Играйте на фишки, ловите удачу и поднимайтесь на вершину топа!',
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
