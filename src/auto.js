// Automatic updates: Cloudflare runs this on a schedule (see "triggers" in wrangler.jsonc). Nothing else is involved.
//
// First drawing:  DrawAnalytics API. Free, no key; asks for a visible credit link (it is in the page footer).
// Double Play:    magayo Lottery Data API. Needs the Worker secret MAGAYO_KEY. The free plan allows 10 requests a
//                 month and there are never more than 9 drawings in a month, so it is asked at most once a day,
//                 only the morning after a drawing, and only for a drawing whose Double Play numbers are missing.
//
// Numbers Jerry typed are never changed. If they differ from the results service, the page asks him to check.

const DAYS_BACK = 14;
const MAX_TRIES = 3; // per drawing, so one unavailable result cannot use up the month's requests
const GAME = 'mi_lotto47';
const STATES = ['MI', 'mi', 'michigan']; // the first one the API accepts is used

const iso = (d) => d.toISOString().slice(0, 10);
const main6 = (d) => [d.n1, d.n2, d.n3, d.n4, d.n5, d.n6];

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'jerry-lotto47 (personal results board)' }, signal: AbortSignal.timeout(15000) });
  let body = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, body };
}

// Returns [{ date, numbers }] as published; the caller validates them
export async function fetchFirst(from, to) {
  let last = 'no answer';
  for (const state of STATES) {
    const r = await getJson(`https://www.drawanalytics.com/api/v1/${state}/${GAME}/results?start_date=${from}&end_date=${to}&limit=20`);
    const rows = Array.isArray(r.body?.data) ? r.body.data : r.body?.data?.results;
    if (r.ok && r.body?.success !== false && Array.isArray(rows)) {
      return rows.map((x) => {
        const numbers = Array.isArray(x.numbers) ? [...x.numbers] : [];
        if (numbers.length === 5 && x.bonus_ball != null) numbers.push(x.bonus_ball); // some feeds split off the sixth ball
        return { date: String(x.draw_date || '').slice(0, 10), numbers };
      });
    }
    last = 'HTTP ' + r.status;
    if (r.status !== 404 && r.status !== 400) break;
  }
  throw new Error('DrawAnalytics: ' + last);
}

// Returns six numbers, or null when the result is not published yet. Errors never include the key.
export async function fetchDouble(date, key) {
  const r = await getJson(`https://www.magayo.com/api/results.php?api_key=${encodeURIComponent(key)}&game=us_mi_lotto_double&draw=${date}`);
  if (!r.ok || !r.body) throw new Error('magayo: HTTP ' + r.status);
  const code = Number(r.body.error);
  if (code === 401) return null;
  if (code !== 0) throw new Error('magayo: error ' + code);
  if (r.body.draw !== date) return null;
  return String(r.body.results).split(',').map(Number);
}

export async function runAuto(env, store, check, now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Detroit', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const from = iso(new Date(Date.parse(today + 'T00:00:00Z') - DAYS_BACK * 864e5));
  const base = new Map((await (await env.ASSETS.fetch('https://assets.local/draws.json')).json()).map((d) => [d.date, d]));
  const status = { first_error: null, double_error: null, differs: [] };

  try {
    const entered = new Map((await store.list()).map((d) => [d.date, d]));
    let good = 0;
    for (const row of await fetchFirst(from, today)) {
      const c = check({ date: row.date, numbers: row.numbers });
      if (c.error) continue;
      good++;
      const have = entered.get(row.date) || base.get(row.date);
      const same = have && main6(have).join() === main6(c.draw).join();
      if (!have || (have.auto && !same)) await store.saveAuto(c.draw); // new, or the service corrected itself
      else if (!same) status.differs.push({ date: row.date, board: main6(have), service: main6(c.draw) });
    }
    if (!good) throw new Error('DrawAnalytics: no usable drawings in the answer');
  } catch (e) { status.first_error = String(e.message || e).slice(0, 120); }

  if (env.MAGAYO_KEY && now.getUTCHours() >= 12) {
    const missing = (await store.list()).filter((d) => d.d1 == null && d.date < today && d.date >= from && base.get(d.date)?.d1 == null).map((d) => d.date);
    const date = await store.takeTicket(missing.reverse(), iso(now), Number(env.MAGAYO_MONTHLY_LIMIT) || 10, MAX_TRIES);
    if (date) {
      try {
        const six = await fetchDouble(date, env.MAGAYO_KEY);
        if (six) {
          const row = (await store.list()).find((d) => d.date === date);
          const c = row && check({ date, numbers: main6(row), double: six });
          if (!c || c.error) throw new Error('magayo: numbers did not pass the checks');
          await store.saveDouble(c.draw);
        }
        status.double_checked = true;
      } catch (e) { status.double_error = String(e.message || e).slice(0, 120); }
    }
  }
  await store.setStatus(status, now.toISOString());
  return status;
}
