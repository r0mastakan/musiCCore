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
let data = { users: [], tracks: [], releases: [], news: [], follows: [], listenEvents: [], updateRequests: [], accepting: true, nextId: 1, telegram: '', siteVersion: '0.1.0' };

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
      releases: Array.isArray(savedData.releases) ? savedData.releases : [],
      follows: Array.isArray(savedData.follows) ? savedData.follows : [],
      listenEvents: Array.isArray(savedData.listenEvents) ? savedData.listenEvents : [],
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

// Учитываем прослушивание только у вошедших пользователей; повтор того же трека засчитывается не чаще раза в 5 минут.
const recordListen = (req, trackKey, ownerId) => {
  const listenerId = req.session?.uid;
  if (!listenerId || !data.users.some(u => u.id === listenerId)) return;
  if (!Array.isArray(data.listenEvents)) data.listenEvents = [];
  const now = Date.now(), cooldown = 5 * 60 * 1000;
  const duplicate = data.listenEvents.some(e => e.listenerId === listenerId && e.trackKey === trackKey && now - e.created < cooldown);
  if (duplicate) return;
  data.listenEvents.push({ listenerId, trackKey, ownerId, created: now });
  // Keep the event log bounded while retaining enough history for a useful all-time leaderboard.
  if (data.listenEvents.length > 100000) data.listenEvents = data.listenEvents.slice(-80000);
  save();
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
app.get('/leaderboard', page('leaderboard.html'));
app.get('/profile/:id', page('profile.html'));
app.get('/release/:id', page('release.html'));
app.get('/settings', page('settings.html'));

const userOf = req => req.session.uid ? data.users.find(x => x.id === req.session.uid) : null;
const userAuth = (req, res, next) => { const u = userOf(req); if (!u) return res.status(401).json({ error: 'auth' }); req.user = u; next(); };
const adminAuth = (req, res, next) => { const u = userOf(req); if (!u || u.role !== 'admin') return res.status(401).json({ error: 'auth' }); req.user = u; next(); };
const pub = u => ({
  id: u.id, nick: u.nick, verified: !!u.verified, role: u.role || 'artist',
  artistName: u.artistName || '', about: u.about || '', contact: u.contact || '', theme: u.theme || 'default', holidayEffects: u.holidayEffects !== false,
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

// Релизы: обложка + до 20 отдельных аудиофайлов.
const releaseUpload = multer({
  storage: multer.diskStorage({
    destination: UP,
    filename: (req, file, cb) => cb(null, 'release-' + crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 80 * 1024 * 1024, files: 21 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const ok = file.fieldname === 'cover'
      ? IMG_EXT.includes(ext) && ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)
      : /^trackAudio_\d+$/.test(file.fieldname) && AUDIO_EXT.includes(ext);
    cb(ok ? null : new Error('bad_release_type'), ok);
  }
}).any();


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

app.put('/api/holiday-effects', userAuth, (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Некорректное значение' });
  req.user.holidayEffects = req.body.enabled;
  save();
  res.json({ enabled: req.user.holidayEffects });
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


// ---------- дискография артиста ----------
const releaseOwner = (release, user) => release && release.userId === user.id;
const releaseTrackRating = track => {
  const submitted = track.ratingTrackId && data.tracks.find(t => t.id === track.ratingTrackId);
  return submitted ? {
    submitted: true, rated: !!submitted.rated, total: submitted.total ?? null,
    scores: submitted.scores || null
  } : { submitted: false, rated: false, total: null, scores: null };
};
const releaseCard = (r, includePrivate = false) => {
  const owner = data.users.find(u => u.id === r.userId);
  return {
    id: r.id, type: r.type, title: r.title, description: r.description || '',
    releaseDate: r.releaseDate || '', genre: r.genre || '',
    artist: r.artist || owner?.artistName || owner?.nick || '',
    status: r.status, hidden: !!r.hidden, created: r.created,
    coverUrl: includePrivate ? `/api/my/release-cover/${r.id}` : `/api/release-cover/${r.id}`,
    url: `/release/${r.id}`,
    tracks: (r.tracks || []).map(t => ({
      id: t.id, title: t.title, duration: t.duration || null,
      audioUrl: `/api/release-audio/${r.id}/${t.id}`,
      ...releaseTrackRating(t)
    })),
    ...(includePrivate ? { userId: r.userId } : {})
  };
};
const findRelease = id => (Array.isArray(data.releases) ? data.releases : []).find(r => String(r.id) === String(id));
app.get('/api/my/releases', userAuth, (req, res) => {
  const items = (data.releases || []).filter(r => r.userId === req.user.id)
    .sort((a,b) => (b.created||0)-(a.created||0)).map(r => releaseCard(r, true));
  res.set('Cache-Control', 'no-store');
  res.json(items);
});
app.get('/api/releases/:id', (req, res) => {
  const r = findRelease(req.params.id);
  if (!r || r.status !== 'published' || r.hidden) return res.status(404).json({ error: 'Релиз не найден' });
  res.set('Cache-Control', 'no-store');
  res.json({ ...releaseCard(r), ownerId: r.userId, viewerIsOwner: req.session.uid === r.userId });
});
app.get('/api/release-cover/:id', (req, res) => {
  const r = findRelease(req.params.id);
  if (!r || r.status !== 'published' || r.hidden) return res.sendStatus(404);
  const file = r.cover && path.join(UP, path.basename(r.cover));
  if (file && fs.existsSync(file)) return res.sendFile(file);
  res.sendFile(path.join(__dirname, 'public', 'default-cover.svg'));
});
app.get('/api/release-audio/:id/:trackId', (req, res) => {
  const r = findRelease(req.params.id);
  if (!r || r.status !== 'published' || r.hidden) return res.sendStatus(404);
  const t = (r.tracks || []).find(x => String(x.id) === String(req.params.trackId));
  if (!t || !t.audio) return res.sendStatus(404);
  const file = path.join(UP, path.basename(t.audio));
  if (!fs.existsSync(file)) return res.sendStatus(404);
  recordListen(req, `release:${r.id}:${t.id}`, r.userId);
  res.sendFile(file);
});
app.get('/api/my/release-cover/:id', userAuth, (req, res) => {
  const r = findRelease(req.params.id);
  if (!releaseOwner(r, req.user)) return res.sendStatus(404);
  const file = r.cover && path.join(UP, path.basename(r.cover));
  if (file && fs.existsSync(file)) return res.sendFile(file);
  res.sendFile(path.join(__dirname, 'public', 'default-cover.svg'));
});
app.get('/api/admin/release-cover/:id', adminAuth, (req, res) => {
  const r = findRelease(req.params.id);
  if (!r) return res.sendStatus(404);
  const file = r.cover && path.join(UP, path.basename(r.cover));
  if (file && fs.existsSync(file)) return res.sendFile(file);
  res.sendFile(path.join(__dirname, 'public', 'default-cover.svg'));
});

const saveReleaseFromRequest = async (req, res, existing = null) => {
  const files = Array.isArray(req.files) ? req.files : [];
  const cover = files.find(f => f.fieldname === 'cover');
  const audioFiles = new Map(files.filter(f => /^trackAudio_\d+$/.test(f.fieldname))
    .map(f => [Number(f.fieldname.split('_')[1]), f]));
  const cleanup = () => rm(...files);
  const fail = (code, message) => { cleanup(); return res.status(code).json({ error: message }); };
  try {
    let tracksInput;
    try { tracksInput = JSON.parse(String(req.body.tracks || '[]')); } catch { return fail(400, 'Некорректный список треков'); }
    const type = String(req.body.type || existing?.type || 'album');
    const title = String(req.body.title || '').trim().slice(0, 120);
    const artist = String(req.body.artist || req.user.artistName || req.user.nick).trim().slice(0, 100);
    const description = String(req.body.description || '').trim().slice(0, 2000);
    const genre = String(req.body.genre || '').trim().slice(0, 60);
    const releaseDate = String(req.body.releaseDate || '').trim().slice(0, 10);
    const status = String(req.body.status || existing?.status || 'draft');
    if (!['album','single'].includes(type)) return fail(400, 'Выбери альбом или сингл');
    if (!title || !artist) return fail(400, 'Укажи название и имя артиста');
    if (!['draft','published'].includes(status)) return fail(400, 'Некорректный статус публикации');
    if (!Array.isArray(tracksInput) || !tracksInput.length || tracksInput.length > 20) return fail(400, 'Добавь от 1 до 20 треков');
    if (type === 'single' && tracksInput.length !== 1) return fail(400, 'У сингла должен быть ровно один трек');
    if (tracksInput.some(t => !t || typeof t.title !== 'string' || !t.title.trim() || t.title.length > 120)) return fail(400, 'У каждого трека должно быть название до 120 символов');
    if (cover && cover.size > 5 * 1024 * 1024) return fail(400, 'Обложка релиза не должна превышать 5 МБ');

    const oldTracks = existing ? (existing.tracks || []) : [];
    const nextTracks = [];
    for (let i = 0; i < tracksInput.length; i++) {
      const item = tracksInput[i];
      const uploaded = audioFiles.get(i);
      const old = item.id ? oldTracks.find(t => String(t.id) === String(item.id)) : null;
      if (item.id && !old) return fail(400, 'Один из треков не принадлежит этому релизу');
      let audio = uploaded ? uploaded.filename : old?.audio;
      let duration = old?.duration || null;
      if (uploaded) {
        try { duration = (await mm.parseFile(uploaded.path, { duration: true })).format.duration; } catch {}
        if (!duration) return fail(400, 'Не удалось прочитать аудиофайл «' + item.title + '»');
      }
      if (!audio) return fail(400, 'Прикрепи аудио для трека «' + item.title + '»');
      nextTracks.push({
        id: old?.id || crypto.randomBytes(8).toString('hex'),
        title: item.title.trim(), audio, duration,
        ratingTrackId: old?.ratingTrackId || null
      });
    }
    const release = existing || {
      id: data.nextId++, userId: req.user.id, created: Date.now(),
      cover: null, tracks: [], hidden: false
    };
    Object.assign(release, {
      type, title, artist, description, genre, releaseDate,
      status, tracks: nextTracks, updated: Date.now()
    });
    const previousCover = release.cover;
    if (cover) release.cover = cover.filename;
    if (previousCover && previousCover !== release.cover) {
      const usedByRelease = (data.releases || []).some(r => r !== release && r.cover === previousCover);
      const usedByRating = data.tracks.some(t => t.cover === previousCover);
      if (!usedByRelease && !usedByRating) rm(path.join(UP, path.basename(previousCover)));
    }
    if (!Array.isArray(data.releases)) data.releases = [];
    if (!existing) data.releases.push(release);
    save();
    res.status(existing ? 200 : 201).json(releaseCard(release, true));
  } catch (error) {
    cleanup();
    res.status(500).json({ error: 'Не удалось сохранить релиз: ' + String(error.message || error).slice(0, 180) });
  }
};
app.post('/api/my/releases', userAuth, (req, res) => {
  releaseUpload(req, res, err => {
    if (err) { rm(...(req.files || [])); return res.status(400).json({ error: err.message === 'bad_release_type' ? 'Проверь формат файлов: аудио WAV/MP3/OGG, обложка JPG/PNG/WEBP' : 'Файл слишком большой или повреждён' }); }
    saveReleaseFromRequest(req, res);
  });
});
app.put('/api/my/releases/:id', userAuth, (req, res) => {
  const release = findRelease(req.params.id);
  if (!releaseOwner(release, req.user)) return res.sendStatus(404);
  releaseUpload(req, res, err => {
    if (err) { rm(...(req.files || [])); return res.status(400).json({ error: err.message === 'bad_release_type' ? 'Проверь формат файлов: аудио WAV/MP3/OGG, обложка JPG/PNG/WEBP' : 'Файл слишком большой или повреждён' }); }
    saveReleaseFromRequest(req, res, release);
  });
});
app.delete('/api/my/releases/:id', userAuth, (req, res) => {
  const release = findRelease(req.params.id);
  if (!releaseOwner(release, req.user)) return res.sendStatus(404);
  const retained = new Set((release.tracks || []).map(t => t.audio));
  for (const track of release.tracks || []) {
    if (track.ratingTrackId) {
      const rating = data.tracks.find(t => t.id === track.ratingTrackId);
      if (rating) rating.releaseId = null, rating.releaseTrackId = null;
    }
  }
  data.releases = data.releases.filter(r => r !== release);
  const stillUsed = new Set(data.tracks.map(t => t.audio));
  for (const file of retained) if (!stillUsed.has(file)) rm(path.join(UP, path.basename(file)));
  if (release.cover && !data.tracks.some(t => t.cover === release.cover)) rm(path.join(UP, path.basename(release.cover)));
  save();
  res.json({ ok: true });
});
app.patch('/api/my/releases/:id/status', userAuth, (req, res) => {
  const release = findRelease(req.params.id);
  if (!releaseOwner(release, req.user)) return res.sendStatus(404);
  const status = String(req.body?.status || '');
  if (!['draft','published'].includes(status)) return res.status(400).json({ error: 'Некорректный статус' });
  release.status = status;
  release.updated = Date.now();
  save();
  res.json({ ok: true, status });
});
app.post('/api/my/releases/:id/tracks/:trackId/submit', userAuth, (req, res) => {
  if (!isAccepting()) return res.status(403).json({ error: 'Приём демок сейчас закрыт' });
  const release = findRelease(req.params.id);
  if (!releaseOwner(release, req.user)) return res.sendStatus(404);
  const track = (release.tracks || []).find(t => String(t.id) === String(req.params.trackId));
  if (!track) return res.status(404).json({ error: 'Трек не найден' });
  if (track.ratingTrackId && data.tracks.some(t => t.id === track.ratingTrackId)) return res.status(409).json({ error: 'Этот трек уже отправлен на оценку' });
  const ratingTrack = {
    id: data.nextId++, userId: req.user.id, title: track.title,
    artist: release.artist || req.user.artistName || req.user.nick,
    audio: track.audio, cover: release.cover || null, duration: track.duration || 0,
    created: Date.now(), rated: 0, scores: null, total: null, rated_at: null,
    releaseId: release.id, releaseTrackId: track.id
  };
  data.tracks.push(ratingTrack);
  track.ratingTrackId = ratingTrack.id;
  save();
  res.status(201).json({ ok: true, rating: releaseTrackRating(track) });
});

app.get('/api/admin/releases', adminAuth, (req, res) => {
  const items = (data.releases || []).slice().sort((a,b) => (b.created||0)-(a.created||0)).map(r => {
    const owner = data.users.find(u => u.id === r.userId);
    return { ...releaseCard(r, true), coverUrl: `/api/admin/release-cover/${r.id}`, ownerNick: owner?.nick || 'неизвестно', ownerName: owner?.artistName || '' };
  });
  res.set('Cache-Control', 'no-store');
  res.json(items);
});
app.patch('/api/admin/releases/:id/visibility', adminAuth, (req, res) => {
  const release = findRelease(req.params.id);
  if (!release) return res.status(404).json({ error: 'Релиз не найден' });
  release.hidden = !!req.body?.hidden;
  save();
  res.json({ ok: true, hidden: release.hidden });
});

// Публичная информация профиля и опубликованные демо.
app.get('/api/public-profile/:id', (req, res) => {
  const u = data.users.find(x => x.id === Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'Профиль не найден' });
  if (!Array.isArray(data.follows)) data.follows = [];
  const tracks = data.tracks
    .filter(t => t.userId === u.id && !t.releaseId)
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
  const publishedReleases = (data.releases || []).filter(r => r.userId === u.id && r.status === 'published' && !r.hidden)
    .sort((a,b)=>(b.releaseDate||'').localeCompare(a.releaseDate||'') || (b.created||0)-(a.created||0));
  const releaseTrackCount = publishedReleases.reduce((sum, r) => sum + (r.tracks || []).length, 0);
  res.set('Cache-Control', 'no-store');
  res.json({
    id: u.id, nick: u.nick, artistName: u.artistName || '', about: u.about || '',
    role: u.role || 'artist', verified: !!u.verified,
    badges: (Array.isArray(u.badges) ? u.badges : []).filter(b => (Array.isArray(u.visibleBadges) ? u.visibleBadges : (Array.isArray(u.badges) ? u.badges.map(x => x.type) : [])).includes(b.type)),
    avatarUrl: u.avatar ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar)}` : '',
    tracksCount: tracks.length + releaseTrackCount, tracks, releases: publishedReleases.map(r => releaseCard(r)), followersCount: followers, followingCount: following,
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
  recordListen(req, `track:${t.id}`, t.userId);
  res.sendFile(file);
});

// Публичный рейтинг прослушиваний по аккаунтам musiCCore.
app.get('/api/leaderboard/listens', (req, res) => {
  const totals = new Map();
  for (const event of (Array.isArray(data.listenEvents) ? data.listenEvents : [])) {
    if (!data.users.some(u => u.id === event.listenerId)) continue;
    totals.set(event.listenerId, (totals.get(event.listenerId) || 0) + 1);
  }
  const rows = [...totals.entries()].map(([userId, listens]) => {
    const user = data.users.find(u => u.id === userId);
    return user ? { id: user.id, nick: user.nick, listens, profileUrl: `/profile/${user.id}`, avatarUrl: user.avatar ? `/api/avatar/${user.id}` : '' } : null;
  }).filter(Boolean).sort((a,b) => b.listens - a.listens || a.nick.localeCompare(b.nick, 'ru')).slice(0, 100);
  res.set('Cache-Control', 'no-store');
  res.json(rows);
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
  const linkedReleaseTrack = t.releaseId && findRelease(t.releaseId);
  if (linkedReleaseTrack) {
    const releaseTrack = (linkedReleaseTrack.tracks || []).find(x => String(x.id) === String(t.releaseTrackId));
    if (releaseTrack) releaseTrack.ratingTrackId = null;
  } else {
    const usedByRelease = (data.releases || []).some(r => (r.tracks || []).some(x => x.audio === t.audio));
    if (!usedByRelease) rm(path.join(UP, t.audio));
    if (t.cover && !(data.releases || []).some(r => r.cover === t.cover)) rm(path.join(UP, t.cover));
  }
  data.tracks = data.tracks.filter(x => x.id !== t.id); save();
  res.json({ ok: true });
});
app.post('/api/admin/accepting', adminAuth, (req, res) => {
  data.accepting = !!req.body?.value; save();
  res.json({ accepting: isAccepting() });
});


// ---------- публикация обновлений между dev и production ----------
// dev: UPDATE_ROLE=dev, UPDATE_HUB_URL=https://production-domain/api/updates/inbox,
//      UPDATE_SHARED_SECRET=<одинаковый длинный секрет на обоих сервисах>.
// production: UPDATE_ROLE=production, UPDATE_SHARED_SECRET=..., GITHUB_TOKEN=...,
//             GITHUB_REPO_OWNER=r0mastakan, GITHUB_REPO_NAME=musiCCore.
const UPDATE_ROLE = process.env.UPDATE_ROLE === 'production' ? 'production' : 'dev';
const UPDATE_SHARED_SECRET = String(process.env.UPDATE_SHARED_SECRET || '');
const UPDATE_OWNER = String(process.env.GITHUB_REPO_OWNER || 'r0mastakan');
const UPDATE_REPO = String(process.env.GITHUB_REPO_NAME || 'musiCCore');
const UPDATE_API = 'https://api.github.com';
const updateSecretMatches = supplied => {
  const a = Buffer.from(UPDATE_SHARED_SECRET);
  const b = Buffer.from(String(supplied || ''));
  return !!UPDATE_SHARED_SECRET && a.length === b.length && crypto.timingSafeEqual(a, b);
};
const githubRequest = async (endpoint, options = {}) => {
  if (!process.env.GITHUB_TOKEN) throw new Error('На production не настроен GITHUB_TOKEN в Railway Variables.');
  const response = await fetch(UPDATE_API + endpoint, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || `GitHub API вернул ошибку ${response.status}`);
  return payload;
};
const repoPath = `/repos/${encodeURIComponent(UPDATE_OWNER)}/${encodeURIComponent(UPDATE_REPO)}`;
const githubDevHead = async () => githubRequest(`${repoPath}/commits/dev`);

// UI получает только режим сервиса; секреты и GitHub token никогда не отдаются клиенту.
app.get('/api/admin/updates/config', adminAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ role: UPDATE_ROLE, configured: UPDATE_ROLE === 'dev' ? !!process.env.UPDATE_HUB_URL && !!UPDATE_SHARED_SECRET : !!process.env.GITHUB_TOKEN && !!UPDATE_SHARED_SECRET });
});

// Тестовый сайт отправляет заявку на production. Секрет передаётся только server-to-server.
app.post('/api/admin/updates/submit', adminAuth, async (req, res) => {
  if (UPDATE_ROLE !== 'dev') return res.status(403).json({ error: 'Отправлять обновления можно только с тестового сайта.' });
  if (!UPDATE_SHARED_SECRET) return res.status(503).json({ error: 'На тестовом Railway не настроен UPDATE_SHARED_SECRET.' });
  let hub;
  try { hub = new URL(String(process.env.UPDATE_HUB_URL || '')); }
  catch { return res.status(503).json({ error: 'Укажи корректный UPDATE_HUB_URL в переменных тестового Railway.' }); }
  if (hub.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(hub.hostname)) return res.status(400).json({ error: 'Адрес production API должен использовать HTTPS.' });
  const version = String(req.body?.version || '').trim().replace(/^v\.\s*/i, '');
  const changelog = String(req.body?.changelog || '').trim();
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return res.status(400).json({ error: 'Введи версию в формате 0.1.1.' });
  if (!changelog || changelog.length > 8000) return res.status(400).json({ error: 'Опиши изменения (до 8000 символов).' });
  try {
    const response = await fetch(hub.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MusiCCore-Update-Secret': UPDATE_SHARED_SECRET },
      body: JSON.stringify({ version, changelog, submittedBy: String(req.user.nick || 'admin').slice(0, 30) }),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Production API вернул ошибку ${response.status}`);
    res.status(201).json({ ok: true, request: result.request });
  } catch (error) {
    res.status(502).json({ error: error.message || 'Не удалось отправить заявку на production.' });
  }
});

// Закрытый входящий endpoint production. Принимает только запрос с общим серверным секретом.
app.post('/api/updates/inbox', async (req, res) => {
  if (UPDATE_ROLE !== 'production') return res.sendStatus(404);
  if (!updateSecretMatches(req.headers['x-musiccore-update-secret'])) return res.status(403).json({ error: 'Недействительная подпись запроса.' });
  const version = String(req.body?.version || '').trim();
  const changelog = String(req.body?.changelog || '').trim();
  const submittedBy = String(req.body?.submittedBy || 'admin').slice(0, 30);
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(version) || !changelog || changelog.length > 8000) return res.status(400).json({ error: 'Некорректные данные обновления.' });
  let head;
  try {
    head = await githubDevHead();
    if (!head || !/^[0-9a-f]{40}$/i.test(head.sha || '')) throw new Error('Invalid dev commit SHA');
  } catch (error) {
    return res.status(502).json({ error: 'Не удалось получить подтверждённый SHA ветки dev: ' + String(error.message || error).slice(0, 300) });
  }
  if (!Array.isArray(data.updateRequests)) data.updateRequests = [];
  const existing = data.updateRequests.find(x => x.status === 'pending');
  if (existing) return res.status(409).json({ error: 'Уже есть ожидающая заявка. Сначала обработай её.' });
  const request = { id: crypto.randomBytes(12).toString('hex'), version, changelog, submittedBy, created: Date.now(), status: 'pending', devSha: head.sha };
  data.updateRequests.push(request);
  save();
  return res.status(201).json({ ok: true, request: { id: request.id, version: request.version, status: request.status } });
});
app.get('/api/admin/updates', adminAuth, (req, res) => {
  if (UPDATE_ROLE !== 'production') return res.status(403).json({ error: 'Заявки на публикацию доступны на основном сайте.' });
  res.set('Cache-Control', 'no-store');
  res.json((Array.isArray(data.updateRequests) ? data.updateRequests : []).slice().sort((a, b) => b.created - a.created));
});
app.post('/api/admin/updates/:id/decision', adminAuth, (req, res) => {
  if (UPDATE_ROLE !== 'production') return res.status(403).json({ error: 'Недоступно на тестовом сайте.' });
  const item = (data.updateRequests || []).find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Заявка не найдена.' });
  const decision = req.body?.decision;
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Неизвестное решение.' });
  if (item.status !== 'pending') return res.status(409).json({ error: 'Эта заявка уже обработана.' });
  item.status = decision;
  item.reviewedAt = Date.now();
  item.reviewedBy = req.user.nick;
  save();
  res.json({ ok: true, request: item });
});
app.post('/api/admin/updates/:id/publish', adminAuth, async (req, res) => {
  if (UPDATE_ROLE !== 'production') return res.status(403).json({ error: 'Publishing is available only on production.' });
  const item = (data.updateRequests || []).find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Request not found.' });
  if (item.status !== 'approved') return res.status(409).json({ error: 'Approve the update first.' });
  if (item.publishing) return res.status(409).json({ error: 'Pull Request preparation is already running.' });
  if (!item.devSha || !/^[0-9a-f]{40}$/i.test(item.devSha)) return res.status(409).json({ error: 'This request has no verified dev commit SHA. Submit it again from the test site.' });
  item.publishing = true;
  save();
  try {
    const releaseBranch = 'release-' + item.version + '-' + item.devSha.slice(0, 7);
    const pullsUrl = repoPath + '/pulls?state=open&head=' + encodeURIComponent(UPDATE_OWNER + ':' + releaseBranch) + '&base=main';
    const openPulls = await githubRequest(pullsUrl);
    let pr = Array.isArray(openPulls) ? openPulls[0] : null;
    if (!pr) {
      try {
        await githubRequest(repoPath + '/git/refs', { method: 'POST', body: JSON.stringify({ ref: 'refs/heads/' + releaseBranch, sha: item.devSha }) });
      } catch (createError) {
        const existingBranch = await githubRequest(repoPath + '/branches/' + encodeURIComponent(releaseBranch));
        if (!existingBranch.commit || existingBranch.commit.sha !== item.devSha) throw createError;
      }
      pr = await githubRequest(repoPath + '/pulls', {
        method: 'POST',
        body: JSON.stringify({ title: 'musiCCore ' + item.version, head: releaseBranch, base: 'main', body: 'musiCCore release ' + item.version + '\n\n' + item.changelog + '\n\nRequest: ' + item.id + '\nVerified dev SHA: ' + item.devSha })
      });
    }
    if (!pr.head || pr.head.sha !== item.devSha) throw new Error('Pull Request SHA does not match the approved commit.');
    item.status = 'pr_open';
    item.pullRequest = pr.html_url;
    item.prNumber = pr.number;
    item.releaseBranch = releaseBranch;
    item.prCreatedAt = Date.now();
    item.publishing = false;
    item.publishError = '';
    save();
    return res.json({ ok: true, status: 'pr_open', version: item.version, pullRequest: pr.html_url });
  } catch (error) {
    item.publishing = false;
    item.publishError = String(error.message || 'Could not create Pull Request').slice(0, 500);
    save();
    return res.status(502).json({ error: item.publishError });
  }
});

app.post('/api/admin/updates/:id/check-merge', adminAuth, async (req, res) => {
  if (UPDATE_ROLE !== 'production') return res.status(403).json({ error: 'Available only on production.' });
  const item = (data.updateRequests || []).find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Request not found.' });
  if (item.status === 'published') return res.json({ ok: true, status: 'published', version: item.version });
  if (item.status !== 'pr_open' || !item.prNumber) return res.status(409).json({ error: 'There is no Pull Request to check.' });
  try {
    const pr = await githubRequest(repoPath + '/pulls/' + encodeURIComponent(item.prNumber));
    if (!pr.merged_at) return res.status(409).json({ error: 'Pull Request has not been merged yet.' });
    item.status = 'published';
    item.publishedAt = Date.parse(pr.merged_at) || Date.now();
    item.publishedBy = req.user.nick;
    item.mergeSha = pr.merge_commit_sha || '';
    data.siteVersion = item.version;
    save();
    return res.json({ ok: true, status: 'published', version: item.version, mergeSha: item.mergeSha });
  } catch (error) {
    return res.status(502).json({ error: String(error.message || error).slice(0, 500) });
  }
});

const server = app.listen(PORT, () => console.log(`Сайт запущен (версия 3): http://localhost:${PORT}  |  Кабинет админа: http://localhost:${PORT}/admin\nПапка сайта: ${__dirname}`));
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.log(`\nОШИБКА: порт ${PORT} уже занят. Значит, старая версия сайта ещё работает в другом чёрном окне.\nЗакрой ВСЕ чёрные окна с сайтом и запусти start.bat заново.`);
  else console.log(e);
  process.exit(1);
});

