require('dotenv').config();
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const mm = require('music-metadata');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TG_ENV = process.env.TELEGRAM || 'r0ma_stakann';
const MAX_SECONDS = 300;
// На хостинге Railway укажи DATA_DIR=/data и подключи Volume к /data.
// Локально по умолчанию используются папки проекта, как и раньше.
const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname);
fs.mkdirSync(DATA_DIR, { recursive: true });
const UP = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UP, { recursive: true });

// ---------- база данных (обычный файл data.json) ----------
const DB_FILE = path.join(DATA_DIR, 'data.json');
let data = { users: [], tracks: [], news: [], follows: [], updateRequests: [], accepting: true, nextId: 1, telegram: '', siteVersion: '0.1.0' };

if (fs.existsSync(DB_FILE)) {
  try {
    const savedData = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

    if (
      !savedData ||
      typeof savedData !== 'object' ||
      Array.isArray(savedData) ||
      !Array.isArray(savedData.users) ||
      !Array.isArray(savedData.tracks)
    ) {
      throw new Error('Invalid database structure');
    }

    data = {
      ...data,
      ...savedData,
      news: Array.isArray(savedData.news) ? savedData.news : [],
      follows: Array.isArray(savedData.follows) ? savedData.follows : [],
      updateRequests: Array.isArray(savedData.updateRequests) ? savedData.updateRequests : [],
      siteVersion: String(savedData.siteVersion || '0.1.0')
    };
  } catch (error) {
    console.error('CRITICAL: Cannot read database:', error.message);
    throw new Error('Database loading failed. Server startup aborted to protect user data.');
  }
} else if (process.env.DATA_DIR) {
  throw new Error('Database file is missing from DATA_DIR. Server startup aborted.');
}

const save = () => {
  const tempFile = DB_FILE + '.tmp';
  fs.writeFileSync(tempFile, JSON.stringify(data));
  fs.renameSync(tempFile, DB_FILE);
};
const lc = s => String(s || '').trim().toLowerCase();
const newUserId = () => data.users.reduce((m, u) => Math.max(m, u.id), 0) + 1;
const tg = () => data.telegram || TG_ENV;

// Аккаунт админа: создаётся один раз из .env. Дальше ник и пароль меняются в самом кабинете.
{
  const envNick = process.env.ADMIN_NICK, envPass = process.env.ADMIN_PASSWORD;
  let admin = data.users.find(u => u.role === 'admin') || data.users.find(u => lc(u.nick) === lc(envNick));
  if (admin) {
    admin.role = 'admin'; admin.verified = 1;
    if (process.env.ADMIN_FORCE_RESET === '1' && envPass) admin.hash = bcrypt.hashSync(envPass, 12); // аварийный сброс пароля
  } else if (envNick && envPass) {
    data.users.push({ id: newUserId(), nick: envNick, hash: bcrypt.hashSync(envPass, 12), verified: 1, role: 'admin', artistName: '', about: '', contact: '' });
  }
  save();
}
const isAccepting = () => !!data.accepting;

// ---------- приложение ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || (process.env.NODE_ENV === 'production' ? (() => { throw new Error('В production обязательно задай SESSION_SECRET в переменных окружения'); })() : crypto.randomBytes(32).toString('hex')),
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 1000 * 60 * 60 * 24 * 7 }
}));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], setHeaders: (res, f) => { if (f.endsWith('.html')) res.set('Cache-Control', 'no-store'); } }));
const page = f => (_, res) => res.sendFile(path.join(__dirname, 'public', f));
app.get('/admin', page('admin.html'));
app.get('/demo', page('demo.html'));
app.get('/cabinet', page('cabinet.html'));
app.get('/profile/:id', page('profile.html'));
app.get('/settings', page('settings.html'));

const userOf = req => req.session.uid ? data.users.find(x => x.id === req.session.uid) : null;
const userAuth = (req, res, next) => { const u = userOf(req); if (!u) return res.status(401).json({ error: 'auth' }); req.user = u; next(); };
const adminAuth = (req, res, next) => { const u = userOf(req); if (!u || u.role !== 'admin') return res.status(401).json({ error: 'auth' }); req.user = u; next(); };
const pub = u => ({
  id: u.id, nick: u.nick, verified: !!u.verified, role: u.role || 'artist',
  artistName: u.artistName || '', about: u.about || '', contact: u.contact || '', theme: u.theme || 'default',
  avatarUrl: u.avatar ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar)}` : '',
  badges: Array.isArray(u.badges) ? u.badges : [],
  visibleBadges: Array.isArray(u.visibleBadges) ? u.visibleBadges : (Array.isArray(u.badges) ? u.badges.map(b => b.type) : []),
  ...(u.role === 'admin' ? { telegram: tg() } : {})
});
const nickError = n => (n.length < 3 || n.length > 30) ? 'Ник: от 3 до 30 символов' : /[<>]/.test(n) ? 'В нике нельзя использовать < и >' : null;

// ---------- публичное ----------
app.get('/api/status', (_, res) => res.json({ accepting: isAccepting(), telegram: tg(), version: data.siteVersion || '0.1.0' }));
app.get('/api/version', (_, res) => { res.set('Cache-Control','no-store'); res.json({ version: data.siteVersion || '0.1.0' }); });
app.put('/api/admin/version', adminAuth, (req,res) => { const version=String(req.body?.version||'').trim().replace(/^v\.\s*/i,''); if(!/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return res.status(400).json({error:'Введи версию в формате 0.1.0'}); data.siteVersion=version; save(); res.json({version}); });

// Публичные новости главной страницы. Возвращаем только опубликованные записи.
app.get('/api/news', (_, res) => {
  const news = (Array.isArray(data.news) ? data.news : [])
    .slice().sort((a, b) => b.created - a.created)
    .map(({ id, title, body, created }) => ({ id, title, body, created }));
  res.set('Cache-Control', 'no-store');
  res.json(news);
});


// Поиск артистов по нику и имени.
app.get('/api/users/search', (req, res) => {
  const q = lc(req.query.q);
  if (q.length < 2) return res.json([]);
  const results = data.users
    .filter(u => lc(u.nick).includes(q) || lc(u.artistName).includes(q))
    .sort((a, b) => {
      const score = u => lc(u.nick) === q || lc(u.artistName) === q ? 0 : (lc(u.nick).startsWith(q) || lc(u.artistName).startsWith(q) ? 1 : 2);
      return score(a) - score(b);
    })
    .slice(0, 20)
    .map(u => ({
      id: u.id, nick: u.nick, artistName: u.artistName || '', role: u.role || 'artist',
      avatarUrl: u.avatar ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar)}` : '',
      visibleBadges: (Array.isArray(u.badges)?u.badges:[]).map(b=>b.type).filter(type=>(Array.isArray(u.visibleBadges)?u.visibleBadges:(Array.isArray(u.badges)?u.badges.map(b=>b.type):[])).includes(type))
    }));
  res.set('Cache-Control', 'no-store');
  res.json(results);
});

const AUDIO_EXT = ['.wav', '.mp3', '.ogg'];
const IMG_EXT = ['.jpg', '.jpeg', '.png', '.webp'];
const upload = multer({
  storage: multer.diskStorage({
    destination: UP,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 80 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const ok = file.fieldname === 'audio' ? AUDIO_EXT.includes(ext) : file.fieldname === 'cover' ? IMG_EXT.includes(ext) : false;
    cb(ok ? null : new Error('bad_type'), ok);
  }
}).fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }]);

// Аватар профиля: отдельная загрузка, до 5 МБ.
const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: UP,
    filename: (req, file, cb) => cb(null, 'avatar-' + crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const ok = IMG_EXT.includes(ext) && ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('bad_avatar_type'), ok);
  }
}).single('avatar');

const rm = (...files) => files.filter(Boolean).forEach(f => fs.unlink(f.path || f, () => {}));
const lastSubmit = new Map();

app.post('/api/submit', (req, res, next) => {
  if (!isAccepting()) return res.status(403).json({ error: 'closed', telegram: tg() });
  const ip = req.ip, now = Date.now();
  if (now - (lastSubmit.get(ip) || 0) < 20000) return res.status(429).json({ error: 'Подожди немного перед следующей отправкой' });
  next();
}, (req, res) => {
  upload(req, res, async (err) => {
    const audio = req.files?.audio?.[0], cover = req.files?.cover?.[0];
    const fail = (code, msg) => { rm(audio, cover); res.status(code).json({ error: msg }); };
    if (err) return fail(400, err.message === 'bad_type' ? 'Неверный формат файла' : 'Файл слишком большой или повреждён');
    const title = String(req.body.title || '').trim().slice(0, 100);
    const artist = String(req.body.artist || '').trim().slice(0, 100);
    if (!audio) return fail(400, 'Прикрепи музыкальный файл');
    if (!title || !artist) return fail(400, 'Впиши название трека и имя артиста');
    if (cover && cover.size > 5 * 1024 * 1024) return fail(400, 'Обложка больше 5 МБ');
    let duration;
    try { duration = (await mm.parseFile(audio.path, { duration: true })).format.duration; } catch { }
    if (!duration) return fail(400, 'Не удалось прочитать аудиофайл');
    if (duration > MAX_SECONDS + 1) return fail(400, 'Трек длиннее 5 минут');
    if (!isAccepting()) return fail(403, 'closed');
    lastSubmit.set(req.ip, Date.now());
    const u = userOf(req);
    data.tracks.push({
      id: data.nextId++, userId: u ? u.id : null, title, artist, audio: audio.filename, cover: cover ? cover.filename : null,
      duration, created: Date.now(), rated: 0, scores: null, total: null, rated_at: null
    });
    save();
    res.json({ ok: true, linked: !!u });
  });
});
// ---------- вход / регистрация / профиль ----------
const attempts = new Map();
const tooMany = (map, ip, max, ms) => {
  const a = map.get(ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > ms) { a.n = 0; a.t = Date.now(); }
  map.set(ip, a);
  return { a, blocked: a.n >= max };
};
app.post('/api/login', (req, res) => {
  const { a, blocked } = tooMany(attempts, req.ip, 10, 15 * 60 * 1000);
  if (blocked) return res.status(429).json({ error: 'Слишком много попыток, подожди 15 минут' });
  const { nick, password } = req.body || {};
  const u = data.users.find(x => lc(x.nick) === lc(nick));
  if (!u || !bcrypt.compareSync(String(password || ''), u.hash)) { a.n++; return res.status(401).json({ error: 'Неверный ник или пароль' }); }
  req.session.uid = u.id;
  res.json(pub(u));
});
const regAttempts = new Map();
app.post('/api/register', (req, res) => {
  const { a, blocked } = tooMany(regAttempts, req.ip, 10, 60 * 60 * 1000);
  if (blocked) return res.status(429).json({ error: 'Слишком много регистраций с этого адреса, попробуй позже' });
  const nick = String(req.body?.nick || '').trim(), password = String(req.body?.password || '');
  const artistName = String(req.body?.artistName || '').trim().slice(0, 100);
  const ne = nickError(nick);
  if (ne) return res.status(400).json({ error: ne });
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: 'Пароль: от 6 символов' });
  if (data.users.some(x => lc(x.nick) === lc(nick))) return res.status(409).json({ error: 'Этот ник уже занят' });
  a.n++;
  const u = { id: newUserId(), nick, hash: bcrypt.hashSync(password, 10), verified: 0, role: 'artist', artistName: artistName || nick, about: '', contact: '' };
  data.users.push(u); save();
  req.session.uid = u.id;
  res.json(pub(u));
});
app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
app.get('/api/me', userAuth, (req, res) => res.json(pub(req.user)));
const THEMES = new Set(['default', 'mono', 'ember', 'purple', 'forest', 'ocean', 'rose']);
app.put('/api/theme', userAuth, (req, res) => {
  const theme = String(req.body?.theme || '');
  if (!THEMES.has(theme)) return res.status(400).json({ error: 'Неизвестная тема' });
  req.user.theme = theme;
  save();
  res.json({ theme });
});

app.put('/api/profile', userAuth, (req, res) => {
  const u = req.user, b = req.body || {};
  if (b.nick !== undefined) {
    const nick = String(b.nick).trim();
    const ne = nickError(nick);
    if (ne) return res.status(400).json({ error: ne });
    if (data.users.some(x => x.id !== u.id && lc(x.nick) === lc(nick))) return res.status(409).json({ error: 'Этот ник уже занят' });
    u.nick = nick;
  }
  if (b.artistName !== undefined) u.artistName = String(b.artistName).trim().slice(0, 100);
  if (b.about !== undefined) u.about = String(b.about).trim().slice(0, 500);
  if (b.contact !== undefined) u.contact = String(b.contact).trim().slice(0, 100);
  if (u.role === 'admin' && b.telegram !== undefined) {
    const t = String(b.telegram).trim().replace(/^https?:\/\/t\.me\//i, '').replace(/^@/, '');
    if (t && !/^[A-Za-z0-9_]{3,32}$/.test(t)) return res.status(400).json({ error: 'Telegram: только латиница, цифры и _ (от 3 символов)' });
    data.telegram = t;
  }
  save();
  res.json(pub(u));
});
// Загрузка и замена аватарки текущего пользователя.
app.post('/api/profile/avatar', userAuth, (req, res) => {
  avatarUpload(req, res, err => {
    if (err) {
      const message = err.message === 'bad_avatar_type'
        ? 'Поддерживаются JPG, PNG и WEBP'
        : 'Аватар не должен быть больше 5 МБ';
      return res.status(400).json({ error: message });
    }
    if (!req.file) return res.status(400).json({ error: 'Выбери изображение' });
    const old = req.user.avatar;
    req.user.avatar = req.file.filename;
    save();
    if (old && old !== req.user.avatar) rm(path.join(UP, path.basename(old)));
    res.json(pub(req.user));
  });
});

// Публичная информация профиля и опубликованные демо.
app.get('/api/public-profile/:id', (req, res) => {
  const u = data.users.find(x => x.id === Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'Профиль не найден' });
  if (!Array.isArray(data.follows)) data.follows = [];
  const tracks = data.tracks
    .filter(t => t.userId === u.id)
    .sort((a, b) => b.created - a.created)
    .map(t => ({
      id: t.id, title: t.title, artist: t.artist, created: t.created,
      rated: !!t.rated, total: t.total,
      coverUrl: `/api/public-track-cover/${t.id}`,
      audioUrl: `/api/public-track-audio/${t.id}`
    }));
  const followers = data.follows.filter(f => f.followingId === u.id).length;
  const following = data.follows.filter(f => f.followerId === u.id).length;
  const viewerId = req.session.uid || null;
  res.set('Cache-Control', 'no-store');
  res.json({
    id: u.id, nick: u.nick, artistName: u.artistName || '', about: u.about || '',
    role: u.role || 'artist', verified: !!u.verified,
    badges: (Array.isArray(u.badges) ? u.badges : []).filter(b => (Array.isArray(u.visibleBadges) ? u.visibleBadges : (Array.isArray(u.badges) ? u.badges.map(x => x.type) : [])).includes(b.type)),
    avatarUrl: u.avatar ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar)}` : '',
    tracksCount: tracks.length, tracks, followersCount: followers, followingCount: following,
    isFollowing: !!viewerId && data.follows.some(f => f.followerId === viewerId && f.followingId === u.id),
    viewerLoggedIn: !!viewerId,
    isOwnProfile: !!viewerId && viewerId === u.id
  });
});

// Администратор управляет официальными бейджами артистов.
app.get('/api/admin/users/:id', adminAuth, (req, res) => {
  const u = data.users.find(x => x.id === Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const tracksCount = data.tracks.filter(t => t.userId === u.id).length;
  res.set('Cache-Control', 'no-store');
  res.json({ id:u.id, nick:u.nick, artistName:u.artistName||'', about:u.about||'', role:u.role||'artist', canManageBadges:(u.role||'artist')!=='admin' || Number(u.id)===Number(req.user.id), avatarUrl:u.avatar?`/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar)}`:'', tracksCount, followersCount:(data.follows||[]).filter(f=>f.followingId===u.id).length, followingCount:(data.follows||[]).filter(f=>f.followerId===u.id).length, badges:Array.isArray(u.badges)?u.badges:[] });
});
app.post('/api/admin/users/:id/badges', adminAuth, (req, res) => {
  const u = data.users.find(x => Number(x.id) === Number(req.params.id) && ((x.role || 'artist') !== 'admin' || Number(x.id) === Number(req.user.id)));
  if (!u) return res.status(404).json({ error: 'Пользователь не найден или недоступен для управления' });
  const type = String(req.body?.type || '');
  if (!['blue_check','og','sponsor'].includes(type)) return res.status(400).json({ error: 'Неизвестный бейдж' });
  if (!Array.isArray(u.badges)) u.badges = [];
  if (!u.badges.some(b => b.type === type)) u.badges.push({ type, grantedAt: Date.now(), grantedBy: req.user.id });
  if (!Array.isArray(u.visibleBadges)) u.visibleBadges = [];
  if (!u.visibleBadges.includes(type)) u.visibleBadges.push(type);
  save();
  res.json({ badges:u.badges });
});
app.delete('/api/admin/users/:id/badges/:type', adminAuth, (req, res) => {
  const u = data.users.find(x => Number(x.id) === Number(req.params.id) && ((x.role || 'artist') !== 'admin' || Number(x.id) === Number(req.user.id)));
  if (!u) return res.status(404).json({ error: 'Пользователь не найден или недоступен для управления' });
  u.badges = (Array.isArray(u.badges)?u.badges:[]).filter(b => b.type !== req.params.type);
  u.visibleBadges = (Array.isArray(u.visibleBadges)?u.visibleBadges:[]).filter(x => x !== req.params.type);
  save(); res.json({ badges:u.badges });
});
// Пользователь может управлять только отображением уже выданных ему бейджей.
app.get('/api/profile/badges', userAuth, (req, res) => {
  const u=req.user, badges=Array.isArray(u.badges)?u.badges:[];
  const visible=Array.isArray(u.visibleBadges)?u.visibleBadges:badges.map(b=>b.type);
  res.json({ badges:badges.map(b=>({ ...b, visible:visible.includes(b.type) })) });
});
app.put('/api/profile/badges', userAuth, (req, res) => {
  const u=req.user, owned=Array.isArray(u.badges)?u.badges.map(b=>b.type):[];
  const requested=Array.isArray(req.body?.visible)?req.body.visible.filter(x=>owned.includes(x)):[];
  u.visibleBadges=[...new Set(requested)]; save();
  res.json({ ok:true, visibleBadges:u.visibleBadges });
});

// Подписка и отписка. Данные хранятся в data.json на Railway Volume.
app.post('/api/users/:id/follow', userAuth, (req, res) => {
  const targetId = Number(req.params.id);
  const target = data.users.find(u => u.id === targetId);
  if (!target) return res.status(404).json({ error: 'Пользователь не найден' });
  if (targetId === req.user.id) return res.status(400).json({ error: 'Нельзя подписаться на себя' });
  if (!Array.isArray(data.follows)) data.follows = [];
  if (!data.follows.some(f => f.followerId === req.user.id && f.followingId === targetId)) {
    data.follows.push({ followerId: req.user.id, followingId: targetId, created: Date.now() });
    save();
  }
  res.json({
    following: true,
    followersCount: data.follows.filter(f => f.followingId === targetId).length
  });
});
app.delete('/api/users/:id/follow', userAuth, (req, res) => {
  const targetId = Number(req.params.id);
  if (!Array.isArray(data.follows)) data.follows = [];
  const before = data.follows.length;
  data.follows = data.follows.filter(f => !(f.followerId === req.user.id && f.followingId === targetId));
  if (data.follows.length !== before) save();
  res.json({
    following: false,
    followersCount: data.follows.filter(f => f.followingId === targetId).length
  });
});

app.get('/api/avatar/:id', (req, res) => {
  const u = data.users.find(x => x.id === Number(req.params.id));
  if (!u || !u.avatar) return res.sendFile(path.join(__dirname, 'public', 'default-cover.svg'));
  const file = path.basename(u.avatar);
  const full = path.join(UP, file);
  if (!fs.existsSync(full)) return res.sendFile(path.join(__dirname, 'public', 'default-cover.svg'));
  res.sendFile(full);
});

app.get('/api/public-track-cover/:id', (req, res) => {
  const t = data.tracks.find(x => x.id === Number(req.params.id));
  if (!t || !t.userId) return res.sendStatus(404);
  res.sendFile(t.cover ? path.join(UP, path.basename(t.cover)) : path.join(__dirname, 'public', 'default-cover.svg'));
});


// Публичное прослушивание демо, отправленных артистом на оценку.
app.get('/api/public-track-audio/:id', (req, res) => {
  const t = data.tracks.find(x => x.id === Number(req.params.id) && x.userId);
  if (!t || !t.audio) return res.sendStatus(404);
  const file = path.join(UP, path.basename(t.audio));
  if (!fs.existsSync(file)) return res.sendStatus(404);
  res.sendFile(file);
});

app.post('/api/password', userAuth, (req, res) => {
  const { current, next } = req.body || {};
  if (!bcrypt.compareSync(String(current || ''), req.user.hash)) return res.status(400).json({ error: 'Текущий пароль неверный' });
  if (String(next || '').length < 6 || String(next).length > 100) return res.status(400).json({ error: 'Новый пароль: от 6 символов' });
  req.user.hash = bcrypt.hashSync(String(next), 12); save();
  res.json({ ok: true });
});

// ---------- кабинет артиста ----------
const mapMy = t => ({
  id: t.id, title: t.title, artist: t.artist, duration: t.duration, created: t.created,
  rated: !!t.rated, total: t.total, scores: t.scores, rated_at: t.rated_at,
  audioUrl: `/api/my/audio/${t.id}`, coverUrl: `/api/my/cover/${t.id}`
});
const mine = (req) => data.tracks.find(x => x.id === +req.params.id && x.userId === req.user.id);
app.get('/api/my/tracks', userAuth, (req, res) =>
  res.json(data.tracks.filter(t => t.userId === req.user.id).sort((a, b) => b.created - a.created).map(mapMy)));
app.get('/api/my/audio/:id', userAuth, (req, res) => { const t = mine(req); if (!t) return res.sendStatus(404); res.sendFile(path.join(UP, t.audio)); });
app.get('/api/my/cover/:id', userAuth, (req, res) => {
  const t = mine(req); if (!t) return res.sendStatus(404);
  res.sendFile(t.cover ? path.join(UP, t.cover) : path.join(__dirname, 'public', 'default-cover.svg'));
});

// ---------- кабинет админа ----------
const mapTrack = t => ({
  id: t.id, title: t.title, artist: t.artist, duration: t.duration, created: t.created,
  rated: !!t.rated, total: t.total, scores: t.scores,
  audioUrl: `/api/admin/audio/${t.id}`, coverUrl: `/api/admin/cover/${t.id}`
});

// Управление новостями доступно только авторизованному администратору.
app.get('/api/admin/news', adminAuth, (req, res) => {
  res.json((Array.isArray(data.news) ? data.news : []).slice().sort((a, b) => b.created - a.created));
});
app.post('/api/admin/news', adminAuth, (req, res) => {
  const title = String(req.body?.title || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!title || !body) return res.status(400).json({ error: 'Заполни заголовок и текст новости' });
  if (title.length > 120) return res.status(400).json({ error: 'Заголовок не должен быть длиннее 120 символов' });
  if (body.length > 5000) return res.status(400).json({ error: 'Текст новости не должен быть длиннее 5000 символов' });
  if (!Array.isArray(data.news)) data.news = [];
  const item = { id: crypto.randomBytes(8).toString('hex'), title, body, created: Date.now() };
  data.news.push(item);
  save();
  res.status(201).json(item);
});
app.delete('/api/admin/news/:id', adminAuth, (req, res) => {
  if (!Array.isArray(data.news)) data.news = [];
  const before = data.news.length;
  data.news = data.news.filter(item => String(item.id) !== String(req.params.id));
  if (data.news.length === before) return res.status(404).json({ error: 'Новость не найдена' });
  save();
  res.json({ ok: true });
});

app.get('/api/admin/tracks', adminAuth, (req, res) => {
  const pending = data.tracks.filter(t => !t.rated).sort((a, b) => a.created - b.created).map(mapTrack);
  const rated = data.tracks.filter(t => t.rated).sort((a, b) => b.rated_at - a.rated_at).slice(0, 200).map(mapTrack);
  res.json({ pending, rated, accepting: isAccepting() });
});
app.get('/api/admin/audio/:id', adminAuth, (req, res) => {
  const t = data.tracks.find(x => x.id === +req.params.id);
  if (!t) return res.sendStatus(404);
  res.sendFile(path.join(UP, t.audio));
});
app.get('/api/admin/cover/:id', adminAuth, (req, res) => {
  const t = data.tracks.find(x => x.id === +req.params.id);
  if (!t) return res.sendStatus(404);
  res.sendFile(t.cover ? path.join(UP, t.cover) : path.join(__dirname, 'public', 'default-cover.svg'));
});
app.post('/api/admin/rate/:id', adminAuth, (req, res) => {
  const s = req.body?.scores;
  if (!s || typeof s !== 'object') return res.status(400).json({ error: 'Нет оценок' });
  const vals = Object.values(s);
  if (!vals.length || vals.length > 12 || vals.some(v => typeof v !== 'number' || v < 0 || v > 10))
    return res.status(400).json({ error: 'Оценки должны быть от 0 до 10' });
  const total = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10;
  const t = data.tracks.find(x => x.id === +req.params.id);
  if (!t) return res.sendStatus(404);
  Object.assign(t, { rated: 1, scores: s, total, rated_at: Date.now() });
  save();
  res.json({ ok: true, total });
});
app.delete('/api/admin/track/:id', adminAuth, (req, res) => {
  const t = data.tracks.find(x => x.id === +req.params.id);
  if (!t) return res.sendStatus(404);
  rm(path.join(UP, t.audio), t.cover && path.join(UP, t.cover));
  data.tracks = data.tracks.filter(x => x.id !== t.id); save();
  res.json({ ok: true });
});
app.post('/api/admin/accepting', adminAuth, (req, res) => {
  data.accepting = !!req.body?.value; save();
  res.json({ accepting: isAccepting() });
});

// ---------- Приём заявок на обновление с тестового сервера ----------
const UPDATE_ROLE = process.env.UPDATE_ROLE || '';
const UPDATE_SHARED_SECRET = process.env.UPDATE_SHARED_SECRET || '';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const UPDATE_OWNER = 'r0mastakan';
const UPDATE_REPO = 'musiCCore';
const updateInboxAttempts = new Map();

async function getDevCommitSha() {
  if (!GITHUB_TOKEN) throw new Error('GITHUB_TOKEN is not configured.');
  const response = await fetch(
    `https://api.github.com/repos/${UPDATE_OWNER}/${UPDATE_REPO}/commits/dev`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28'
      },
      signal: AbortSignal.timeout(10000)
    }
  );
  if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
  const commit = await response.json();
  if (!/^[a-f0-9]{40}$/i.test(commit.sha || '')) throw new Error('Invalid SHA.');
  return commit.sha;
}

app.post('/api/updates/inbox', async (req, res) => {
  if (UPDATE_ROLE !== 'production' || !UPDATE_SHARED_SECRET) {
    return res.sendStatus(404);
  }

  const supplied = Buffer.from(String(req.get('x-musiccore-update-secret') || ''), 'utf8');
  const expected = Buffer.from(UPDATE_SHARED_SECRET, 'utf8');

  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.sendStatus(403);
  }

  const now = Date.now();
  const ip = req.ip || 'unknown';
  const previous = updateInboxAttempts.get(ip);

  if (previous && now - previous.started < 60000 && previous.count >= 20) {
    return res.status(429).json({ error: 'Слишком много запросов' });
  }

  if (!previous || now - previous.started >= 60000) {
    updateInboxAttempts.set(ip, { started: now, count: 1 });
  } else {
    previous.count++;
  }

  const version = String(req.body?.version || '').trim();
  const changelog = String(req.body?.changelog || '').trim();

  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    return res.status(400).json({ error: 'Некорректная версия' });
  }

  if (!changelog || changelog.length > 4000) {
    return res.status(400).json({ error: 'Некорректное описание обновления' });
  }

  if (!Array.isArray(data.updateRequests)) data.updateRequests = [];

  if (data.updateRequests.some(item => item.status === 'pending')) {
    return res.status(409).json({ error: 'Уже есть ожидающая заявка' });
  }

  let devSha;
  try {
    devSha = await getDevCommitSha();
  } catch (error) {
    console.error('Could not capture dev commit SHA:', error.message);
    return res.status(502).json({ error: 'Could not verify test version. Request not saved.' });
  }
  const request = {
    id: crypto.randomUUID(),
    version,
    changelog,
    status: 'pending',
    source: 'dev',
    devSha,
    createdAt: Date.now()
  };

  data.updateRequests.push(request);
  save();

  return res.status(201).json({ ok: true, id: request.id });
});

const server = app.listen(PORT, () => console.log(`Сайт запущен (версия 3): http://localhost:${PORT}  |  Кабинет админа: http://localhost:${PORT}/admin\nПапка сайта: ${__dirname}`));
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.log(`\nОШИБКА: порт ${PORT} уже занят. Значит, старая версия сайта ещё работает в другом чёрном окне.\nЗакрой ВСЕ чёрные окна с сайтом и запусти start.bat заново.`);
  else console.log(e);
  process.exit(1);
});