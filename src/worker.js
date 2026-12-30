// Jerry's Lotto 47 board: static page plus a small API so Jerry can enter new draws himself.
//
// Static files in ./public are served by Cloudflare's asset handler. Requests to /api/* run this Worker.
// Entered draws live in a SQLite-backed Durable Object (one instance named "main"), so there is no
// separate database to create. draws.json holds the history up to Dec 26, 2026; the page merges
// the entered draws on top of it (an entered draw replaces a draws.json draw on the same date).
//
// Each drawing has six main numbers (n1..n6) and, when known, six Double Play numbers (d1..d6).
//
// New drawings are also added on a schedule; see auto.js.
//
// Writes need the entry PIN, stored as the Worker secret ENTRY_PIN (never in this repo).
// Five wrong PINs in a row lock entry for 15 minutes.

import { DurableObject } from 'cloudflare:workers';
import { runAuto } from './auto.js';

const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow, noarchive' },
});

// Today's date in Michigan, as YYYY-MM-DD
const todayMI = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Detroit', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

// Check a draw sent from the page. Returns { draw } or { error } with a message Jerry can read.
export function checkDraw(body) {
  const date = String(body?.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) return { error: 'Please pick the date of the drawing.' };
  if (new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) !== date) return { error: 'That date does not exist.' };
  const wd = new Date(date + 'T00:00:00Z').getUTCDay();
  if (wd !== 3 && wd !== 6) return { error: 'Lotto 47 is drawn on Wednesdays and Saturdays. That date is neither.' };
  if (date > todayMI()) return { error: 'That drawing has not happened yet.' };
  if (date < '2025-01-01') return { error: 'The board starts in January 2025.' };
  const main = checkSix(body?.numbers, '');
  if (main.error) return main;
  const draw = { date };
  main.nums.forEach((x, i) => { draw['n' + (i + 1)] = x; });
  // Double Play is optional: leave it out and any Double Play numbers already saved for the date stay.
  if (body?.double != null) {
    const dbl = checkSix(body.double, 'Double Play: ');
    if (dbl.error) return dbl;
    dbl.nums.forEach((x, i) => { draw['d' + (i + 1)] = x; });
  }
  return { draw };
}

function checkSix(given, label) {
  const raw = Array.isArray(given) ? given : [];
  if (raw.length !== 6) return { error: label + 'Please fill in all six numbers.' };
  const nums = raw.map((x) => Number(x));
  if (nums.some((x) => !Number.isInteger(x) || x < 1 || x > 47)) return { error: label + 'Each number must be from 1 to 47.' };
  if (new Set(nums).size !== 6) return { error: label + 'The same number is in there twice. Each of the six is different.' };
  return { nums: nums.sort((a, b) => a - b) };
}

export class DrawStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS draws (
      date TEXT PRIMARY KEY, n1 INTEGER NOT NULL, n2 INTEGER NOT NULL, n3 INTEGER NOT NULL,
      n4 INTEGER NOT NULL, n5 INTEGER NOT NULL, n6 INTEGER NOT NULL, entered_at TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS double_draws (
      date TEXT PRIMARY KEY, d1 INTEGER NOT NULL, d2 INTEGER NOT NULL, d3 INTEGER NOT NULL,
      d4 INTEGER NOT NULL, d5 INTEGER NOT NULL, d6 INTEGER NOT NULL)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS auto_draws (date TEXT PRIMARY KEY)'); // which draws were added by the schedule
    this.sql.exec('CREATE TABLE IF NOT EXISTS auto_status (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS double_tries (date TEXT NOT NULL, day TEXT NOT NULL PRIMARY KEY)'); // one request a day at most
    this.sql.exec('CREATE TABLE IF NOT EXISTS pin_guard (id INTEGER PRIMARY KEY CHECK (id = 1), fails INTEGER NOT NULL, locked_until INTEGER NOT NULL)');
    this.sql.exec('INSERT OR IGNORE INTO pin_guard (id, fails, locked_until) VALUES (1, 0, 0)');
  }

  list() {
    return this.sql.exec(`SELECT draws.date AS date, n1, n2, n3, n4, n5, n6, d1, d2, d3, d4, d5, d6, entered_at,
      auto_draws.date IS NOT NULL AS auto
      FROM draws LEFT JOIN double_draws ON double_draws.date = draws.date LEFT JOIN auto_draws ON auto_draws.date = draws.date ORDER BY draws.date`).toArray();
  }

  // Returns { ok: true } or { ok: false, locked: bool, minutes?: n }
  async checkPin(given, expected) {
    const g = this.sql.exec('SELECT fails, locked_until FROM pin_guard WHERE id = 1').one();
    const now = Date.now();
    if (g.locked_until > now) return { ok: false, locked: true, minutes: Math.ceil((g.locked_until - now) / 60000) };
    const enc = new TextEncoder();
    const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
    const same = crypto.subtle.timingSafeEqual(a, b);
    if (same) {
      this.sql.exec('UPDATE pin_guard SET fails = 0, locked_until = 0 WHERE id = 1');
      return { ok: true };
    }
    const fails = g.fails + 1;
    if (fails >= MAX_FAILS) {
      this.sql.exec('UPDATE pin_guard SET fails = 0, locked_until = ? WHERE id = 1', now + LOCK_MS);
      return { ok: false, locked: true, minutes: LOCK_MS / 60000 };
    }
    this.sql.exec('UPDATE pin_guard SET fails = ? WHERE id = 1', fails);
    return { ok: false, locked: false };
  }

  save(d) {
    const at = new Date().toISOString();
    this.sql.exec(`INSERT INTO draws (date, n1, n2, n3, n4, n5, n6, entered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET n1 = excluded.n1, n2 = excluded.n2, n3 = excluded.n3, n4 = excluded.n4,
      n5 = excluded.n5, n6 = excluded.n6, entered_at = excluded.entered_at`, d.date, d.n1, d.n2, d.n3, d.n4, d.n5, d.n6, at);
    this.sql.exec('DELETE FROM auto_draws WHERE date = ?', d.date); // typed by hand now, so the schedule leaves it alone
    if (d.d1 != null) this.saveDouble(d);
    return { ...d, entered_at: at };
  }

  saveDouble(d) {
    this.sql.exec('INSERT OR REPLACE INTO double_draws (date, d1, d2, d3, d4, d5, d6) VALUES (?, ?, ?, ?, ?, ?, ?)',
      d.date, d.d1, d.d2, d.d3, d.d4, d.d5, d.d6);
  }

  // Adds a drawing from the schedule. Never touches one that was typed by hand, even if it arrived a moment ago.
  saveAuto(d) {
    const typed = this.sql.exec('SELECT COUNT(*) AS c FROM draws WHERE date = ? AND date NOT IN (SELECT date FROM auto_draws)', d.date).one().c > 0;
    if (typed) return false;
    this.save(d);
    this.sql.exec('INSERT OR REPLACE INTO auto_draws (date) VALUES (?)', d.date);
    return true;
  }

  // Picks the drawing to ask Double Play numbers for and records the request, or returns null if none is allowed now
  takeTicket(dates, day, monthlyLimit, maxTries) {
    const n = (q, ...p) => this.sql.exec(q, ...p).one().c;
    if (n('SELECT COUNT(*) AS c FROM double_tries WHERE day = ?', day)) return null;
    if (n('SELECT COUNT(*) AS c FROM double_tries WHERE substr(day, 1, 7) = ?', day.slice(0, 7)) >= monthlyLimit) return null;
    const date = dates.find((d) => n('SELECT COUNT(*) AS c FROM double_tries WHERE date = ?', d) < maxTries);
    if (!date) return null;
    this.sql.exec('INSERT INTO double_tries (date, day) VALUES (?, ?)', date, day);
    return date;
  }

  getStatus() {
    const r = this.sql.exec('SELECT body FROM auto_status WHERE id = 1').toArray()[0];
    return r ? JSON.parse(r.body) : null;
  }

  setStatus(s, at) {
    const old = this.getStatus() || {};
    const body = {
      last_run: at,
      last_ok: s.first_error ? old.last_ok || null : at,
      first_error: s.first_error,
      // a Double Play problem stays on show until a later request works
      double_error: s.double_error || (s.double_checked ? null : old.double_error || null),
      differs: s.first_error ? old.differs || [] : s.differs,
    };
    this.sql.exec('INSERT OR REPLACE INTO auto_status (id, body) VALUES (1, ?)', JSON.stringify(body));
  }

  remove(date) {
    const had = this.sql.exec('SELECT COUNT(*) AS c FROM draws WHERE date = ?', date).one().c > 0;
    if (had) {
      this.sql.exec('DELETE FROM draws WHERE date = ?', date);
      this.sql.exec('DELETE FROM double_draws WHERE date = ?', date);
      this.sql.exec('DELETE FROM auto_draws WHERE date = ?', date);
    }
    return had;
  }
}

async function api(request, env, url) {
  const store = env.DRAWS.get(env.DRAWS.idFromName('main'));
  const pinSet = typeof env.ENTRY_PIN === 'string' && env.ENTRY_PIN.length > 0;
  const path = url.pathname.replace(/\/+$/, '');

  if (path === '/api/draws' && request.method === 'GET') {
    return json({ draws: await store.list(), entry_ready: pinSet, auto: { ...(await store.getStatus()), double_ready: !!env.MAGAYO_KEY } });
  }

  // Everything below changes data and needs the PIN
  if (!['POST', 'DELETE'].includes(request.method)) return json({ error: 'Not allowed.' }, 405);
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return json({ error: 'Not allowed.' }, 403);
  if (!pinSet) return json({ error: 'Entering draws is not switched on yet. Mike needs to set the PIN.' }, 503);
  const pin = await store.checkPin(request.headers.get('x-entry-pin') || '', env.ENTRY_PIN);
  if (!pin.ok) {
    return pin.locked
      ? json({ error: `Too many wrong PINs. Entry is paused for ${pin.minutes} minute${pin.minutes === 1 ? '' : 's'}.`, pin: 'locked' }, 429)
      : json({ error: 'That PIN is not right.', pin: 'wrong' }, 401);
  }

  if (path === '/api/pin' && request.method === 'POST') return json({ ok: true });

  if (path === '/api/draws' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Something went wrong sending that. Please try again.' }, 400); }
    const r = checkDraw(body);
    if (r.error) return json({ error: r.error }, 400);
    return json({ ok: true, draw: await store.save(r.draw) });
  }

  const m = path.match(/^\/api\/draws\/(\d{4}-\d{2}-\d{2})$/);
  if (m && request.method === 'DELETE') {
    const gone = await store.remove(m[1]);
    return gone ? json({ ok: true }) : json({ error: 'There is no entered draw on that date.' }, 404);
  }

  return json({ error: 'Not found.' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url); } catch (e) { console.error(e); return json({ error: 'Something went wrong on the server. Please try again.' }, 500); }
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env) {
    const store = env.DRAWS.get(env.DRAWS.idFromName('main'));
    console.log('auto update', JSON.stringify(await runAuto(env, store, checkDraw, new Date(controller.scheduledTime))));
  },
};
