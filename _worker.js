// منبه الفجر — واجهة البيانات على Cloudflare Pages Functions + D1
// Fajr Alarm (Cloudflare Pages advanced mode: serves the app + data API).
// Needs: a D1 binding named DB, and a secret named ADMIN_KEY (admin password).
// Tables are created automatically on first request.

let ready = false;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stats (cc TEXT NOT NULL, day TEXT NOT NULL, f TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (cc, day, f))`,
  `CREATE TABLE IF NOT EXISTS live (cc TEXT NOT NULL, day TEXT NOT NULL, p TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (cc, day, p))`,
  `CREATE TABLE IF NOT EXISTS members (cc TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS notices (id TEXT PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (uid TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pledges (cc TEXT NOT NULL, city TEXT NOT NULL, day TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (cc, city, day))`
];

const PR = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
const CC = /^[A-Z]{2}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const UID = /^[a-z0-9]{16,40}$/;
const CITY = /^[a-z0-9-]{2,40}$/;
const FIELD = /^(fajr|dhuhr|asr|maghrib|isha)_(m|h|k)$|^n$/;
const limit = f => (f.endsWith('_k') ? 20 : 1);

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS'
  }
});
const bad = () => json({ error: 'bad-request' }, 400);

async function init(db) {
  if (ready) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  ready = true;
}

async function handleApi(request, env, params) {
  if (request.method === 'OPTIONS') return json({});
  const db = env.DB;
  if (!db) return json({ error: 'missing D1 binding "DB"' }, 500);
  await init(db);

  const url = new URL(request.url);
  const path = [].concat(params.path || []).join('/');

  try {
    // ---------- reads ----------
    if (request.method === 'GET' && path === 'state') {
      const cc = url.searchParams.get('cc') || '';
      const day = url.searchParams.get('day') || '';
      const sc = url.searchParams.get('sc') || '';
      const pday = url.searchParams.get('pday') || '';
      if (!CC.test(cc) || !DAY.test(day)) return bad();
      const ccs = [cc];
      if (CC.test(sc) && sc !== cc) ccs.push(sc);
      const q = ccs.map(c => db.prepare('SELECT day, f, v FROM stats WHERE cc = ?1 AND day IN (?2, ?3)').bind(c, day, 'all'));
      q.push(db.prepare('SELECT p, v FROM live WHERE cc = ?1 AND day = ?2').bind(cc, day));
      q.push(db.prepare('SELECT n FROM members WHERE cc = ?1').bind(cc));
      q.push(db.prepare('SELECT id, text, at, until FROM notices WHERE id IN (?1, ?2) AND until > ?3').bind(cc, 'ALL', Date.now()));
      const withPl = DAY.test(pday);
      if (withPl) q.push(db.prepare('SELECT city, v FROM pledges WHERE cc = ?1 AND day = ?2').bind(cc, pday));
      const r = await db.batch(q);
      const out = { stats: {}, live: {}, mem: 0, notices: [], now: Date.now() };
      ccs.forEach((c, i) => {
        const td = {}, all = {};
        for (const row of r[i].results) (row.day === 'all' ? all : td)[row.f] = row.v;
        out.stats[c] = { td, all };
      });
      const n = ccs.length;
      for (const row of r[n].results) out.live[row.p] = row.v;
      out.mem = (r[n + 1].results[0] || {}).n || 0;
      out.notices = r[n + 2].results;
      out.pledges = {};
      if (withPl) for (const row of r[n + 3].results) out.pledges[row.city] = row.v;
      return json(out);
    }

    if (request.method === 'GET' && path === 'backup') {
      const uid = url.searchParams.get('uid') || '';
      if (!UID.test(uid)) return bad();
      const row = await db.prepare('SELECT data FROM users WHERE uid = ?1').bind(uid).first();
      return json({ data: row ? JSON.parse(row.data) : null });
    }

    // ---------- writes ----------
    if (request.method !== 'POST') return json({ error: 'not-found' }, 404);
    const b = await request.json().catch(() => null);
    if (!b || typeof b !== 'object') return bad();

    if (path === 'delta') {
      const { cc, day, inc, incAll } = b;
      if (!CC.test(cc) || !DAY.test(day)) return bad();
      const st = [];
      const add = (d, map) => {
        if (!map || typeof map !== 'object') return;
        for (const f of Object.keys(map)) {
          const v = map[f];
          if (!FIELD.test(f) || !Number.isInteger(v) || v === 0 || Math.abs(v) > limit(f)) continue;
          st.push(db.prepare(
            'INSERT INTO stats (cc, day, f, v) VALUES (?1, ?2, ?3, MAX(0, ?4)) ON CONFLICT (cc, day, f) DO UPDATE SET v = MAX(0, v + ?4)'
          ).bind(cc, d, f, v));
        }
      };
      add(day, inc);
      add('all', incAll);
      if (st.length > 40) return bad();
      if (st.length) await db.batch(st);
      return json({ ok: true });
    }

    if (path === 'arrive') {
      const { cc, day, p } = b;
      if (!CC.test(cc) || !DAY.test(day) || !PR.includes(p)) return bad();
      await db.prepare('INSERT INTO live (cc, day, p, v) VALUES (?1, ?2, ?3, 1) ON CONFLICT (cc, day, p) DO UPDATE SET v = v + 1').bind(cc, day, p).run();
      return json({ ok: true });
    }

    if (path === 'pledge') {
      const { cc, city, day, n } = b;
      if (!CC.test(cc) || !CITY.test(city) || !DAY.test(day) || (n !== 1 && n !== -1)) return bad();
      await db.prepare('INSERT INTO pledges (cc, city, day, v) VALUES (?1, ?2, ?3, MAX(0, ?4)) ON CONFLICT (cc, city, day) DO UPDATE SET v = MAX(0, v + ?4)').bind(cc, city, day, n).run();
      return json({ ok: true });
    }

    if (path === 'member') {
      const { cc, n } = b;
      if (!CC.test(cc) || (n !== 1 && n !== -1)) return bad();
      await db.prepare('INSERT INTO members (cc, n) VALUES (?1, MAX(0, ?2)) ON CONFLICT (cc) DO UPDATE SET n = MAX(0, n + ?2)').bind(cc, n).run();
      return json({ ok: true });
    }

    if (path === 'backup') {
      const { uid, data } = b;
      if (!UID.test(uid)) return bad();
      const s = JSON.stringify(data || {});
      if (s.length > 150000) return json({ error: 'too-large' }, 413);
      await db.prepare('INSERT INTO users (uid, data, at) VALUES (?1, ?2, ?3) ON CONFLICT (uid) DO UPDATE SET data = ?2, at = ?3').bind(uid, s, Date.now()).run();
      return json({ ok: true });
    }

    if (path === 'admin') {
      return json({ ok: !!env.ADMIN_KEY && b.key === env.ADMIN_KEY });
    }

    if (path === 'notice') {
      if (!env.ADMIN_KEY || b.key !== env.ADMIN_KEY) return json({ ok: false, error: 'denied' }, 403);
      const cc = b.cc;
      if (cc !== 'ALL' && !CC.test(cc)) return bad();
      if (b.stop) {
        await db.prepare('DELETE FROM notices WHERE id = ?1').bind(cc).run();
        return json({ ok: true });
      }
      const text = String(b.text || '').trim().slice(0, 120);
      if (!text || !Number.isInteger(b.until)) return bad();
      await db.prepare('INSERT INTO notices (id, text, at, until) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (id) DO UPDATE SET text = ?2, at = ?3, until = ?4')
        .bind(cc, text, Date.now(), b.until).run();
      return json({ ok: true });
    }

    return json({ error: 'not-found' }, 404);
  } catch (e) {
    return json({ error: 'server-error' }, 500);
  }
}

// Pages advanced mode entry: /api/* → data API, everything else → the app files
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // never serve the app signing key or build files
    if (/^\/(signing|\.github|app)(\/|$)/i.test(url.pathname) || /\.(keystore|jks|yml|yaml)$/i.test(url.pathname)) {
      return new Response('Not found', { status: 404 });
    }
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, { path: url.pathname.slice(5).split('/').filter(Boolean) });
    }
    return env.ASSETS.fetch(request);
  }
};
