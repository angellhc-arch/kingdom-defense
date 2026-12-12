// Kingdom Defense player service: nicknames, daily play time, admin controls.
// Storage: Supabase Postgres (env POSTGRES_URL, set automatically by the Vercel Supabase integration).
// Admin password: env ADMIN_PASSWORD (checked only here, never sent to the browser).
const { Pool } = require('pg');
let pool = null, ready = null;
function getPool() {
  if (pool) return pool;
  if (global.__kdTestPool) return (pool = global.__kdTestPool);
  const cs = process.env.POSTGRES_URL || process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
  if (!cs) return null;
  pool = new Pool({ connectionString: cs.replace(/[?&]sslmode=[^&]*/, ''), ssl: { rejectUnauthorized: false }, max: 2 });
  return pool;
}
async function q(sql, params) { return (await getPool().query(sql, params)).rows; }
function migrate() {
  if (!ready) ready = (async () => {
    await q(`create table if not exists kd_players (nick text primary key, created_at bigint not null default 0, paused_until bigint not null default 0, reset_ver integer not null default 0)`);
    await q(`create table if not exists kd_play (day text not null, nick text not null, seconds integer not null default 0, primary key (day, nick))`);
    await q(`create table if not exists kd_config (key text primary key, value text not null)`);
  })().catch(e => { ready = null; throw e; });
  return ready;
}
function today() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); } // Korea date
function cleanNick(n) {
  n = String(n || '').trim().replace(/\s+/g, ' ');
  return n.length >= 1 && n.length <= 12 ? n : null;
}
function isAdmin(body) {
  const pw = process.env.ADMIN_PASSWORD;
  return !!pw && typeof body.password === 'string' && body.password === pw;
}
async function limitMin() { const r = await q(`select value from kd_config where key='limitMin'`); return r.length ? +r[0].value || 0 : 0; }
// Allowed play hours (Korea time), stored as "HH:MM-HH:MM"; empty = any time. Overnight ranges like 22:00-07:00 work.
function parseHM(t) { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(t || '')); return m ? +m[1] * 60 + +m[2] : null; }
async function getWindow() { const r = await q(`select value from kd_config where key='window'`); const v = r.length ? r[0].value : ''; const [a, b] = v.split('-'); return parseHM(a) != null && parseHM(b) != null ? { start: a, end: b } : null; }
function windowState(w, now) {
  if (!w) return { inside: true, secToEnd: null };
  const k = new Date(now + 9 * 3600e3), cur = k.getUTCHours() * 60 + k.getUTCMinutes() + k.getUTCSeconds() / 60;
  const s = parseHM(w.start), e = parseHM(w.end);
  if (s === e) return { inside: true, secToEnd: null };
  const inside = s < e ? cur >= s && cur < e : cur >= s || cur < e;
  const toEnd = ((e - cur) + 1440) % 1440;
  return { inside, secToEnd: inside ? Math.round(toEnd * 60) : null };
}
async function ensurePlayer(nick) { await q(`insert into kd_players (nick, created_at) values ($1, $2) on conflict (nick) do nothing`, [nick, Date.now()]); }
async function status(nick) {
  const [lim, pl, pr, win] = await Promise.all([
    limitMin(),
    q(`select seconds from kd_play where day=$1 and nick=$2`, [today(), nick]),
    q(`select paused_until, reset_ver from kd_players where nick=$1`, [nick]),
    getWindow(),
  ]);
  const playedSec = pl.length ? +pl[0].seconds : 0, pu = pr.length ? +pr[0].paused_until : 0, now = Date.now();
  let allowed = true, reason = '';
  if (pu > now) { allowed = false; reason = 'paused'; }
  else if (lim > 0 && playedSec >= lim * 60) { allowed = false; reason = 'limit'; }
  const ws = windowState(win, now);
  if (allowed && !ws.inside) { allowed = false; reason = 'window'; }
  let remainingSec = lim > 0 ? Math.max(0, lim * 60 - playedSec) : null;
  if (ws.secToEnd != null) remainingSec = remainingSec == null ? ws.secToEnd : Math.min(remainingSec, ws.secToEnd);
  return { ok: true, nick, allowed, reason, limitMin: lim, playedSec, remainingSec, window: win,
    pausedUntil: pu > now ? pu : 0, resetVer: pr.length ? +pr[0].reset_ver : 0, serverTime: now };
}
module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!getPool()) return res.status(503).json({ ok: false, error: 'storage not configured' });
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const action = body.action;
  try {
    await migrate();
    if (action === 'register' || action === 'status' || action === 'heartbeat') {
      const nick = cleanNick(body.nick);
      if (!nick) return res.status(400).json({ ok: false, error: '닉네임은 1~12자로 입력하세요.' });
      await ensurePlayer(nick);
      if (action === 'heartbeat') {
        const sec = Math.max(0, Math.min(120, Math.round(+body.seconds || 0)));
        const st0 = await status(nick);
        if (st0.allowed && sec > 0)
          await q(`insert into kd_play (day, nick, seconds) values ($1, $2, $3) on conflict (day, nick) do update set seconds = kd_play.seconds + excluded.seconds`, [today(), nick, sec]);
      }
      return res.json(await status(nick));
    }
    if (!String(action || '').startsWith('admin')) return res.status(400).json({ ok: false, error: 'unknown action' });
    if (!isAdmin(body)) return res.status(401).json({ ok: false, error: '비밀번호가 틀렸습니다.' });
    if (action === 'adminLogin') return res.json({ ok: true });
    if (action === 'adminList') {
      const now = Date.now();
      const rows = await q(`select p.nick, p.paused_until, coalesce(d.seconds, 0) as seconds from kd_players p left join kd_play d on d.nick = p.nick and d.day = $1 order by p.nick`, [today()]);
      return res.json({ ok: true, limitMin: await limitMin(), window: await getWindow(), serverTime: now,
        players: rows.map(r => ({ nick: r.nick, playedSec: +r.seconds, pausedUntil: +r.paused_until > now ? +r.paused_until : 0 })) });
    }
    if (action === 'adminSetLimit') {
      const m = Math.max(0, Math.min(1440, Math.round(+body.minutes || 0)));
      await q(`insert into kd_config (key, value) values ('limitMin', $1) on conflict (key) do update set value = excluded.value`, [String(m)]);
      return res.json({ ok: true, limitMin: m });
    }
    if (action === 'adminSetWindow') {
      const a = String(body.start || ''), b = String(body.end || '');
      if (!a && !b) { await q(`delete from kd_config where key='window'`); return res.json({ ok: true, window: null }); }
      if (parseHM(a) == null || parseHM(b) == null || a === b) return res.status(400).json({ ok: false, error: '시작과 끝 시각을 올바르게 입력하세요.' });
      await q(`insert into kd_config (key, value) values ('window', $1) on conflict (key) do update set value = excluded.value`, [a + '-' + b]);
      return res.json({ ok: true, window: { start: a, end: b } });
    }
    const nick = cleanNick(body.nick);
    if (!nick) return res.status(400).json({ ok: false, error: '플레이어를 선택하세요.' });
    if (action === 'adminPause') {
      const m = Math.max(1, Math.min(10080, Math.round(+body.minutes || 0)));
      const until = Date.now() + m * 60e3;
      await q(`update kd_players set paused_until=$2 where nick=$1`, [nick, until]);
      return res.json({ ok: true, pausedUntil: until });
    }
    if (action === 'adminUnpause') { await q(`update kd_players set paused_until=0 where nick=$1`, [nick]); return res.json({ ok: true }); }
    if (action === 'adminReset') {
      await q(`update kd_players set reset_ver = reset_ver + 1, paused_until = 0 where nick=$1`, [nick]);
      await q(`delete from kd_play where nick=$1 and day=$2`, [nick, today()]);
      return res.json({ ok: true });
    }
    return res.status(400).json({ ok: false, error: 'unknown action' });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e.message || e) });
  }
};
