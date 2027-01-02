// Telegram Mini App с играми. Без зависимостей, нужен Node 18+.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const TOKEN = process.env.BOT_TOKEN;
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL; // публичный https-адрес этого сервера
const PORT = process.env.PORT || 3000;
if (!TOKEN) { console.error('Задайте BOT_TOKEN'); process.exit(1); }

// ---------- база данных ----------
// Если заданы TURSO_URL и TURSO_TOKEN, данные хранятся в облачной SQLite (Turso) и переживают перезапуски сервера.
// Иначе локально: games.db (Node 22+) или db.json.
const DIR = process.env.DATA_DIR || __dirname;
const JSON_FILE = path.join(DIR, 'db.json');
const db = { users: {} };
const TURSO = (process.env.TURSO_URL || '').trim().replace(/^libsql:/, 'https:').replace(/\/+$/, '');
const TABLE = 'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, data TEXT NOT NULL)';
const UPSERT = 'INSERT INTO users (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data';
let sql = null;

async function turso(statements) {
  const requests = statements.map(([q, args = []]) => ({ type: 'execute', stmt: { sql: q, args: args.map(value => ({ type: 'text', value })) } }));
  const r = await fetch(`${TURSO}/v2/pipeline`, { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${(process.env.TURSO_TOKEN || '').trim()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [...requests, { type: 'close' }] }) });
  if (!r.ok) throw new Error(`Turso ответил ${r.status}`);
  const { results } = await r.json();
  const bad = results.find(x => x.type === 'error');
  if (bad) throw new Error(`Turso: ${bad.error.message}`);
  return results.map(x => x.response?.result);
}

// изменённые игроки копятся и отправляются пачкой; при сбое связи отправка повторяется
const dirty = new Set();
let sending = null;
function flush() {
  return sending ||= (async () => {
    while (dirty.size) {
      const batch = [...dirty].slice(0, 100);
      batch.forEach(u => dirty.delete(u));
      try { await turso(batch.map(u => [UPSERT, [u.id, JSON.stringify(u)]])); }
      catch (e) { batch.forEach(u => dirty.add(u)); console.error('Не удалось сохранить:', e.message); break; }
    }
  })().finally(() => { sending = null; });
}

function save(...list) {
  if (TURSO) { list.forEach(u => dirty.add(u)); flush(); return; }
  if (sql) { for (const u of list) sql.prepare(UPSERT).run(u.id, JSON.stringify(u)); return; }
  fs.writeFileSync(JSON_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(JSON_FILE + '.tmp', JSON_FILE); // запись не портится при выключении
}

async function load() {
  if (TURSO) {
    const [, found] = await turso([[TABLE], ['SELECT id, data FROM users']]);
    for (const row of found.rows) db.users[row[0].value] = JSON.parse(row[1].value);
    setInterval(() => dirty.size && flush(), 3000).unref();
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { setTimeout(() => process.exit(0), 8000).unref(); flush().then(() => process.exit(0)); });
    console.log(`База Turso, игроков: ${found.rows.length}`);
    return;
  }
  try {
    const { DatabaseSync } = require('node:sqlite');
    sql = new DatabaseSync(path.join(DIR, 'games.db'));
    sql.exec('PRAGMA journal_mode=WAL; ' + TABLE);
  } catch (e) { console.warn('SQLite недоступен, сохраняю в db.json:', e.message); }
  if (sql) for (const row of sql.prepare('SELECT id, data FROM users').all()) db.users[row.id] = JSON.parse(row.data);
  if (!Object.keys(db.users).length && fs.existsSync(JSON_FILE)) {
    db.users = JSON.parse(fs.readFileSync(JSON_FILE)).users || {};
    if (sql) for (const [id, u] of Object.entries(db.users)) save(Object.assign(u, { id }));
  }
}

const user = id => db.users[id] ||= { id: String(id), coins: START, stars: 0, bonusAt: 0, round: null, wins: 0, losses: 0 };

// ---------- экономика: xanax покупается за Telegram Stars; обратный обмен 200 xanax = 1 ⭐, вывод звёзд от 10 ----------
const PER_STAR = 100, MAX_STARS = 10000;
const STAR_RATE = 200, MIN_WITHDRAW = 10; // 200 xanax = 1 ⭐, т.е. 100 xanax = 0.5 ⭐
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
};
const MAX = { basketball: 5, bowling: 10 };
const MIN_MS = { basketball: 3000, bowling: 500 };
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

// уровни: 1–5 по 10 000, дальше каждый следующий уровень стоит 100 000, максимум 100
const level = c => c <= 40000 ? Math.max(1, Math.ceil(c / 10000)) : Math.min(100, 5 + Math.floor((c - 40001) / 100000));
const levelFrom = l => l === 1 ? 0 : l <= 5 ? (l - 1) * 10000 + 1 : 40001 + (l - 5) * 100000;
// то, что о человеке видят другие; pid — случайный, Telegram ID не раскрывается
function card(u) {
  if (!u.pid) { u.pid = crypto.randomBytes(8).toString('hex'); save(u); }
  return { pid: u.pid, name: u.name || 'Игрок', photo: u.photo || '', lvl: level(u.coins) };
}
const byPid = pid => Object.values(db.users).find(x => x.pid && x.pid === pid);
const profile = u => ({ ...card(u), admin: !!u.admin, bonusIn: Math.max(0, (u.bonusAt || 0) + DAY - Date.now()), coins: u.coins, stars: Math.round((u.stars || 0) * 100) / 100, wins: u.wins, losses: u.losses, entry: ENTRY });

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
    return { rows: all.slice(0, 20).map(x => ({ ...card(x), v: val(x), me: x === u })),
      place: all.indexOf(u) + 1, mine: val(u) ?? null, players: all.length };
  },
  profile(u, { pid }) {
    const x = byPid(pid);
    if (!x) throw new Error('Игрок не найден');
    const lvl = level(x.coins);
    return { player: { ...card(x), balance: x.coins, wins: x.wins, losses: x.losses, best: x.best || {}, username: x.username || '', me: x === u,
      from: levelFrom(lvl), next: lvl < 100 ? levelFrom(lvl + 1) : 0,
      place: 1 + Object.values(db.users).filter(o => o.coins > x.coins).length } };
  },
  async gift(u, { pid, amount }) {
    const to = byPid(pid);
    if (!to) throw new Error('Игрок не найден');
    if (to === u) throw new Error('Себе подарить нельзя');
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_BET) throw new Error('Неверная сумма');
    if (u.coins < amount) throw new Error('Не хватает xanax');
    u.coins -= amount; to.coins += amount; save(u, to);
    await tg('sendMessage', { chat_id: Number(to.id), text: `🎁 ${u.name} дарит вам ${amount} xanax` }).catch(() => {});
    return profile(u);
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
  async buy(u, { stars }) {   // счёт в Telegram Stars; xanax начисляется только после оплаты
    if (!Number.isSafeInteger(stars) || stars < 1 || stars > MAX_STARS) throw new Error(`Можно купить от 1 до ${MAX_STARS} звёзд за раз`);
    const title = `${stars * PER_STAR} xanax`;
    return { link: await tg('createInvoiceLink', { title, description: 'Игровая валюта. 200 xanax можно обменять на 1 ⭐, вывод от 10 ⭐ по заявке.',
      payload: `xanax:${u.id}:${stars}`, currency: 'XTR', prices: [{ label: title, amount: stars }] }) };
  },
  take(u) {
    if (!u.admin) throw new Error('Только для админов');
    u.coins = Math.min(1e12, u.coins + TAKE); return profile(u);
  },
  bonus(u) {
    if (Date.now() - (u.bonusAt || 0) < DAY) throw new Error('Бонус доступен раз в 24 часа');
    u.bonusAt = Date.now(); u.coins += BONUS; return profile(u);
  },
  exchange(u, { coins }) {   // xanax → звёзды: 200 xanax = 1 ⭐ (100 xanax = 0.5 ⭐)
    const n = Number(coins);
    if (!Number.isSafeInteger(n) || n < 100) throw new Error('Минимум 100 xanax');
    if (u.coins < n) throw new Error('Не хватает xanax');
    u.coins -= n;
    u.stars = Math.round(((u.stars || 0) + n / STAR_RATE) * 100) / 100;
    return profile(u);
  },
  withdraw(u, { stars }) {   // звёзды → заявка админу: Bot API не переводит звёзды пользователю
    const n = Number(stars);
    if (!Number.isSafeInteger(n) || n < MIN_WITHDRAW) throw new Error(`Минимум ${MIN_WITHDRAW} звёзд`);
    if ((u.stars || 0) < n) throw new Error('Недостаточно звёзд');
    u.stars = Math.round((u.stars - n) * 100) / 100;
    u.payouts ||= [];
    u.payouts.push({ stars: n, at: Date.now(), status: 'pending' });
    const owner = process.env.OWNER_ID;
    if (owner) {   // ссылка на игрока, чтобы админ сразу открыл чат с ним
      const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const text = [`💸 Заявка на вывод: ${n} ⭐`,
        `Кому: <a href="tg://user?id=${u.id}">${esc(u.name || 'Игрок')}</a>`,
        u.username ? `Профиль: https://t.me/${u.username}` : 'Имени пользователя (@) нет',
        `ID: <code>${u.id}</code>`].join('\n');
      tg('sendMessage', { chat_id: Number(owner), text, parse_mode: 'HTML' }).catch(e => console.error('Заявка на вывод не отправлена:', e.message));
    }
    return profile(u);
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
  room(u, { name }) {
    if (!Object.hasOwn(rooms, name)) throw new Error('Нет такой комнаты');
    rooms[name].seen.set(u.id, Date.now());
    return view(name, u);
  },
  rocketBet(u, { bet }) {
    const r = rooms.rocket;
    if (r.phase !== 'bet') throw new Error('Ракета уже летит, ждите следующий раунд');
    if (r.bets.some(b => b.id === u.id)) throw new Error('Ставка уже сделана');
    hold(u, bet); r.bets.push({ id: u.id, name: u.name, bet });
    return view('rocket', u);
  },
  rocketOut(u) {
    advance();
    const r = rooms.rocket, b = r.bets.find(x => x.id === u.id);
    if (r.phase !== 'fly' || !b || b.m) throw new Error('Забирать нечего');
    b.m = Math.floor(multiplier(Date.now() - r.at) * 100) / 100;
    if (b.m >= r.point) { delete b.m; throw new Error('Ракета уже взорвалась'); }
    b.win = Math.floor(b.bet * b.m);
    release(u, b.bet, b.win);
    return view('rocket', u);
  },
  rouletteBet(u, { bet, pick }) {
    const r = rooms.roulette;
    if (r.phase !== 'bet') throw new Error('Ставки закрыты, колесо крутится');
    if (!Object.hasOwn(PICKS, pick) && !/^n([1-9]|[12]\d|3[0-6])$/.test(pick)) throw new Error('Нет такой ставки');
    if (r.bets.filter(b => b.id === u.id).length >= 3) throw new Error('Максимум 3 ставки за раунд');
    hold(u, bet); r.bets.push({ id: u.id, name: u.name, bet, pick });
    return view('roulette', u);
  },
  jackpotBet(u, { bet }) {
    const r = rooms.jackpot;
    if (r.phase !== 'bet') throw new Error('Идёт розыгрыш, ждите следующий раунд');
    let b = r.bets.find(x => x.id === u.id);
    if (!b && r.bets.length >= 20) throw new Error('В раунде уже 20 игроков');
    hold(u, bet);
    if (b) b.bet += bet; else r.bets.push(b = { id: u.id, name: u.name, bet });
    if (r.bets.length >= 2 && !r.at) r.at = Date.now();   // отсчёт пошёл, когда есть соперник
    return view('jackpot', u);
  },
  jackpotCancel(u) {
    const r = rooms.jackpot, i = r.bets.findIndex(x => x.id === u.id);
    if (r.phase !== 'bet' || r.bets.length !== 1 || i < 0) throw new Error('Ставку уже нельзя забрать');
    u.coins += r.bets[i].bet; u.escrow -= r.bets[i].bet; r.bets = [];
    return view('jackpot', u);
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

// ---------- онлайн-комнаты: общий раунд для всех ----------
const TIME = { rocket: { bet: 7000, end: 4000 }, roulette: { bet: 15000, spin: 7000 }, jackpot: { bet: 20000, spin: 8000 } };
const PICKS = { red: [n => REDS.includes(n), 2], black: [n => !REDS.includes(n), 2], even: [n => n % 2 === 0, 2], odd: [n => n % 2 === 1, 2],
  low: [n => n <= 18, 2], high: [n => n >= 19, 2], d1: [n => n <= 12, 3], d2: [n => n > 12 && n <= 24, 3], d3: [n => n > 24, 3] };
const REDS = [1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36];
const rooms = {
  rocket:   { phase: 'bet', at: Date.now(), bets: [], history: [], seen: new Map() },
  roulette: { phase: 'bet', at: Date.now(), bets: [], history: [], seen: new Map() },
  jackpot:  { phase: 'bet', at: 0, bets: [], history: [], seen: new Map() },
};
const multiplier = ms => Math.exp(.16 * ms / 1000);
// ставка в комнате числится в escrow: если сервер выключится посреди раунда, она вернётся
function hold(u, bet) { stake(u, bet); u.escrow = (u.escrow || 0) + bet; }
function release(u, bet, reward) { u.escrow -= bet; settle(u, reward, bet); save(u); }
function advance() {
  const now = Date.now(), { rocket, roulette, jackpot } = rooms;
  const next = (r, phase) => { r.phase = phase; r.at = now; };

  if (rocket.phase === 'bet' && now - rocket.at >= TIME.rocket.bet) {
    // RTP 100%: вероятность долететь до ×m ровно 1/m
    rocket.point = Math.min(1000, Math.floor(100 / (1 - crypto.randomInt(1e9) / 1e9)) / 100);
    next(rocket, 'fly');
  } else if (rocket.phase === 'fly' && multiplier(now - rocket.at) >= rocket.point) {
    for (const b of rocket.bets) if (!b.m) release(db.users[b.id], b.bet, 0);
    rocket.history = [rocket.point, ...rocket.history].slice(0, 12);
    next(rocket, 'end');
  } else if (rocket.phase === 'end' && now - rocket.at >= TIME.rocket.end) { rocket.bets = []; next(rocket, 'bet'); }

  // рулетка без зеро (36 секторов): выплаты ×2, ×3, ×36 дают RTP 100%
  if (roulette.phase === 'bet' && now - roulette.at >= TIME.roulette.bet) {
    if (!roulette.bets.length) roulette.at = now;
    else { roulette.number = crypto.randomInt(1, 37); next(roulette, 'spin'); }
  } else if (roulette.phase === 'spin' && now - roulette.at >= TIME.roulette.spin) {
    const n = roulette.number;
    for (const b of roulette.bets) {
      const [test, mult] = PICKS[b.pick] || [x => x === +b.pick.slice(1), 36];
      release(db.users[b.id], b.bet, test(n) ? b.bet * mult : 0);
    }
    roulette.history = [n, ...roulette.history].slice(0, 12); roulette.bets = []; next(roulette, 'bet');
  }

  // общий банк: шанс победы равен доле в банке, комиссии нет
  if (jackpot.phase === 'bet' && jackpot.at && now - jackpot.at >= TIME.jackpot.bet) {
    const total = jackpot.bets.reduce((s, b) => s + b.bet, 0);
    let t = jackpot.ticket = crypto.randomInt(total);
    jackpot.winner = jackpot.bets.findIndex(b => (t -= b.bet) < 0);
    next(jackpot, 'spin');
  } else if (jackpot.phase === 'spin' && now - jackpot.at >= TIME.jackpot.spin) {
    const total = jackpot.bets.reduce((s, b) => s + b.bet, 0), w = jackpot.bets[jackpot.winner];
    jackpot.bets.forEach((b, i) => release(db.users[b.id], b.bet, i === jackpot.winner ? total : 0));
    jackpot.history = [{ name: w.name, total, chance: Math.round(w.bet / total * 100) }, ...jackpot.history].slice(0, 5);
    jackpot.bets = []; jackpot.phase = 'bet'; jackpot.at = 0;
  }
}
// то, что видит игрок: без чужих ID и без будущей точки взрыва
function view(name, u) {
  advance();
  const r = rooms[name], now = Date.now();
  for (const [id, t] of r.seen) if (now - t > 5000) r.seen.delete(id);
  return { ...profile(u), online: r.seen.size, phase: r.phase, at: r.at, now, length: TIME[name][r.phase] || 0, history: r.history,
    point: name === 'rocket' && r.phase === 'end' ? r.point : undefined,
    number: name === 'roulette' && r.phase === 'spin' ? r.number : undefined,
    ticket: name === 'jackpot' && r.phase === 'spin' ? r.ticket : undefined,
    winner: name === 'jackpot' && r.phase === 'spin' ? r.winner : undefined,
    bets: r.bets.map(({ id, ...b }) => ({ ...b, ...card(db.users[id]), who: r.bets.findIndex(x => x.id === id), me: id === u.id })) };
}
// загрузка базы; ставки, прерванные выключением сервера, возвращаются.
// Если база недоступна, сервер не стартует, чтобы не затереть балансы пустыми.
const ready = load().then(() => {
  for (const [id, u] of Object.entries(db.users)) { u.id = id; if (u.escrow) { u.coins += u.escrow; u.escrow = 0; save(u); } }
}).catch(e => { console.error('База недоступна:', e.message); process.exit(1); });
setInterval(advance, 200).unref();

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
    await ready;
    const u = user(tgUser.id);
    u.admin = ADMINS.has(String(tgUser.id));
    const first = String(tgUser.first_name || 'Игрок').slice(0, 24);
    const photo = /^https:\/\//.test(tgUser.photo_url || '') ? String(tgUser.photo_url).slice(0, 300) : '';
    const username = /^\w{3,32}$/.test(tgUser.username || '') ? tgUser.username : '';
    if (u.name !== first || u.photo !== photo || u.username !== username) { Object.assign(u, { name: first, photo, username }); save(u); }
    const result = await api[name](u, body, tgUser);
    if (name !== 'room') save(u, ...(name === 'give' ? [db.users[body.id]] : []));
    send(200, result);
  } catch (e) { send(400, { error: e.message }); }
}).listen(PORT, () => console.log('Сервер на порту ' + PORT));

// ---------- бот (long polling) ----------
// разбор счёта: сумма и покупатель должны совпадать с тем, что было выставлено
function order(payload, fromId, currency, total) {
  const [kind, id, stars] = String(payload).split(':');
  const n = Number(stars);
  return kind === 'xanax' && id === String(fromId) && currency === 'XTR' && total === n && Number.isSafeInteger(n) && n >= 1 && n <= MAX_STARS ? n : 0;
}

async function onUpdate(up) {
  const q = up.pre_checkout_query;
  if (q) {
    const ok = !!order(q.invoice_payload, q.from.id, q.currency, q.total_amount);
    return tg('answerPreCheckoutQuery', { pre_checkout_query_id: q.id, ok, ...(ok ? {} : { error_message: 'Счёт устарел, откройте покупку заново' }) });
  }
  const m = up.message;
  if (!m) return;
  const pay = m.successful_payment;
  if (pay) {
    const stars = order(pay.invoice_payload, m.from.id, pay.currency, pay.total_amount);
    if (!stars) return console.error('Неизвестный платёж', pay.telegram_payment_charge_id);
    const u = user(m.from.id);
    u.payments ||= [];
    if (u.payments.some(p => p.charge === pay.telegram_payment_charge_id)) return;   // уже начислено
    u.coins += stars * PER_STAR;
    u.payments.push({ charge: pay.telegram_payment_charge_id, stars, at: Date.now() });
    save(u);
    if (TURSO) await flush();
    return tg('sendMessage', { chat_id: m.chat.id, text: `✅ Начислено ${stars * PER_STAR} xanax` });
  }
  if (m.text?.startsWith('/paysupport'))
    return tg('sendMessage', { chat_id: m.chat.id, text: 'Проблема с оплатой? Напишите администратору бота: укажите дату покупки и количество звёзд.' });
  if (m.text?.startsWith('/profile') && m.chat.type === 'private') {
    const u = user(m.from.id); u.name ||= String(m.from.first_name || 'Игрок').slice(0, 24); save(u);
    return tg('sendMessage', { chat_id: m.chat.id, text: `👤 ${u.name}\n⭐ Уровень ${level(u.coins)}\n💊 ${u.coins} xanax\n🏆 Побед ${u.wins} · поражений ${u.losses}`,
      reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] } });
  }
  if (m.text?.startsWith('/start'))
    return tg('sendMessage', { chat_id: m.chat.id, text: '🎰 Играйте на ксанаксы (xanax), ловите удачу и поднимайтесь на вершину топа!',
      reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] } });
}

if (!process.env.NO_POLL) tg('setMyCommands', { commands: [{ command: 'start', description: 'Играть' }, { command: 'profile', description: 'Мой профиль' }, { command: 'paysupport', description: 'Помощь с оплатой' }] }).catch(e => console.error(e.message));
// кнопка меню бота всегда ведёт на актуальный адрес (на телефоне он меняется после перезапуска)
if (APP_URL && !process.env.NO_POLL) tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: APP_URL } } }).catch(e => console.error(e.message));

(async function poll(offset = 0) {
  if (process.env.NO_POLL) return;
  await ready;
  try {
    for (const up of await tg('getUpdates', { offset, timeout: 30 })) {
      offset = up.update_id + 1;
      await onUpdate(up).catch(e => console.error(e.message));
    }
  } catch (e) { console.error(e.message); await new Promise(r => setTimeout(r, 3000)); }
  setImmediate(poll, offset);
})();

// бесплатный Render усыпляет сервис без входящих запросов: раз в 10 минут обращаемся к своему публичному адресу
if (process.env.RENDER_EXTERNAL_URL)
  setInterval(() => fetch(process.env.RENDER_EXTERNAL_URL).catch(e => console.error('Пинг:', e.message)), 600000).unref();
