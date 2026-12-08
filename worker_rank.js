// 999 challenge ranking (Cloudflare Worker + D1, binding name: DB)
// One row per device: best cash-out (yen), best peak profit (yen), best single chain (balls), longest survival (spins).
//  GET  /rank?id=            -> { cash:[{n,v,h}], prof:[...], ichi:[...], spins:[...], me:{nick,nts,cash,prof,ichi,spins} }
//                               lists = top 100, cached for 60 s; h = short hash of the device id (to mark your own row)
//  POST /nick {id,nick}      -> set / change nickname (24h cooldown after a change)
//  POST /rec  {id,nick,cash,prof,ichi,spins[,live][,end]} -> keep the best of each per device (cash = profit at the moment the player cashed out)
//       live = current profit of the run in progress (shown in the cash list with a live mark until the run ends), end = run finished (clears live)
//  cash list = finished best cash-outs + every run in progress in profit (l:1); a device can appear once of each kind
//  rows also carry o = the row's rank 24 h ago (hourly snapshots; missing = new), me gets meO = {board: rank 24 h ago}; old = 1 when a 24 h old snapshot exists
//  cron (every minute): compares the lists with the previous minute and writes ranking news to R2 (binding EV, key rank_ev.json):
//       top 3 = anyone who enters or climbs inside the top 3; top 10 = anyone who enters the top 10 (only once a list has 30+ entries); each once a day per player/list/rank
//  spins list: lsp = spins of the run in progress; the best row is marked l:1 while that run holds the record; a run in progress below the best gets its own l:1 row (the finished best stays)
const NICK = /^[A-Za-z぀-ゟ゠-ヿ一-鿿가-힣ㄱ-ㆎ]{1,8}$/u;
const ID = /^[a-z0-9]{12,32}$/;
const DAY = 86400000, TTL = 60000, HOUR = 3600000, BOARDS = ['cash', 'spins', 'ichi'];
const H = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Content-Type': 'application/json; charset=utf-8' };
const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: H });
const int = (v, lo, hi) => { v = Math.round(Number(v)); return Number.isFinite(v) && v >= lo && v <= hi ? v : null; };
const COLS = ['cash', 'prof', 'ichi', 'spins'];
// plausibility checks (reject obviously edited numbers):
//  ichi : a single chain's payout in balls -> multiple of 300, at most 200,000
//  prof : peak profit in yen -> needs payouts: at most 3.72 yen per ball of the best chain x a generous number of chains (spins/70 + 2)
//  spins: may grow at most 80,000 per elapsed minute (+8,000) since the last accepted record
//  run  : profit of a run (live, or cash with lsp) <= 4 yen x (100,000 balls + 1,200 balls per spin of that run)
//         (simulated: a legit RUSH chain beats this about once in 2 million chains)
//  POST /start {id,nick,sv:1} -> new server-wallet run (rid; see 'server wallet' below; pages without sv must reload). Older note: /start {id,nick,lsp} -> new run token (rid). Records of a run must carry its rid; spins of the run may grow at most
//         8,000 + 30,000 per minute since the token was issued (rejected and logged otherwise).
//  stats : the page counts normal spins/hits (ns,nh) and ST spins/hits (ss,sh) of the run; a hit rate more than 8 sigma above
//          the machine's (normal 1/999.9 + 1/538.8, ST 1/7.7) means the odds were tampered with -> blocked
//  nick  : unique (case-insensitive) among devices, letters only, no swear words
//  /rec  : one record per device per 10 s (a finished run is always accepted)
//  a device that fails any check is logged (table cheat: time, device, nick, reason, values, hashed IP) and blocked:
//  ban = 1 hides all its rows from every list and later records are silently ignored (it is told ok, so it does not notice)
const runOK = (yen, sp) => yen <= 4 * (100000 + 1200 * sp);
const GRACE = Date.parse('2026-11-29T03:10:00+09:00');   // until then, pages opened before run tokens existed may still send records without one
const TICK_KEY = 'f2144f339679cdb5';
const PN = 1 / 999.9 + 1 / 538.8, PS = 1 / 7.7;
const z = (k, n, p) => n > 0 ? (k - n * p) / Math.sqrt(n * p * (1 - p)) : 0;
const statsBad = c => !!c && ((c.ns >= 3000 && z(c.nh, c.ns, PN) > 8) || (c.ss >= 150 && z(c.sh, c.ss, PS) > 8));
const BADWORDS = ['씨발', '시발', '병신', '좆', '존나', '개새', '새끼', '지랄', '느금', '니미', '애미', '애비', '섹스', '자지', '보지', '창녀', 'fuck', 'shit', 'bitch', 'sex', 'nigg', 'dick', 'pussy', '노무현', '노미현'];
let BADX = [];   // banned words added from the admin page (meta 'badw')
const badNick = n => { const s = n.toLowerCase(); return BADWORDS.concat(BADX).some(b => s.includes(b)); };
const nickTaken = async (db, nick, id) => !!(await db.prepare('SELECT 1 FROM dev WHERE lower(nick) = lower(?) AND id <> ? LIMIT 1').bind(nick, id).first());
const lastReq = new Map();   // per isolate: last /rec time per device

// ── server wallet: challenge runs started with /start {sv:1} ──
// Every draw that moves money (normal spin, 7500 RUSH, charge upgrade, ST hit spin, extra-3000 count) comes from a random stream
// that only the server knows (sfc32, seeded per run). The run's state is kept at p = spins the page has reported as played.
//  POST /draw {id,nick,rid,pos[,skip]} -> commits pos (p <= pos <= issued), then sends the next LA (300) spins:
//       {ok, from, n, h:[[spin index, 'z'|'c', rush 0|1, ST rounds [[hit spin 0-4 | -1, extra wins], ...]]], bust, a:{net, sp, p}}
//       outcomes are a pure function of the state, so asking again returns the same spins; spins sent but never reported are not charged.
//       skip:1 = play until the next hit (or until money runs out) and commit all of it at once (a long dry spell cannot be seen and dodged)
//  POST /end2 {id,nick,rid,pos,quit} -> commits pos and ends the run; quit = cash-out (profit at that point counts for the cash list)
//  money is in balls: 100,000 yen = 25,000 balls, a spin costs 250/28 balls, 7 % of every payout is lost (same as the page);
//  the page's 'complete' rule (more than 99,999 balls net in one day ends the day, the rest of that payout is lost) and its 4,000-spin days are copied.
const SV_COST = 250 / 28, SV_KEEP = 1 - 0.07, SV_BAL0 = 25000, SV_COMP = 99999, SV_DAYN = 4000, LA = 300, PZ = 1 / 999.9, PC = 1 / 538.8;
const LEGACY_UNTIL = Date.parse('2026-11-30T12:00:00+09:00');   // runs started before the server wallet may still send page-made records until then
function rnd(s) { const r = s.r; let a = r[0], b = r[1], c = r[2], d = r[3]; const t = (((a + b) | 0) + d) | 0; d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0; r[0] = a; r[1] = b; r[2] = c; r[3] = d; return (t >>> 0) / 4294967296; }
const svNet = s => s.pd * SV_KEEP - s.p * SV_COST;
const svCan = s => SV_BAL0 + svNet(s) >= SV_COST;
const svCopy = s => Object.assign({}, s, { r: s.r.slice() });
function svStep(s) {   // one normal spin (the caller checked svCan); returns the hit or null
  s.p++; s.sp++;
  const x = rnd(s); let hit = null;
  if (x < PZ + PC) {
    const z = x < PZ, ru = z ? rnd(s) < 0.5 : rnd(s) < 0.005, c = [];
    let g = ru ? 7500 : z ? 3000 : 300;
    if (ru) {
      for (;;) {
        let h = -1; for (let i = 0; i < 5; i++) if (rnd(s) < PS) { h = i; break; }
        if (h < 0) { c.push([-1, 0]); s.sp += 5; break; }
        let u = 0; while (rnd(s) < 0.5) u++;
        c.push([h, u]); s.sp += h + 1; g += 3000 * (1 + u);
      }
      s.ru++;
    }
    const dn = svNet(s) - s.n0, gg = dn + g * SV_KEEP > SV_COMP ? Math.max(0, (SV_COMP - dn) / SV_KEEP) : g;
    s._lh = { gg, ic0: s.ic, pk0: s.pk };
    s.pd += gg; s.h++; if (gg > s.ic) s.ic = Math.round(gg);
    if (gg < g) { s.cp++; s.d0 = s.sp; s.n0 = svNet(s); }
    const pf = Math.round(svNet(s) * 4); if (pf > s.pk) s.pk = pf;
    hit = [z ? 'z' : 'c', ru ? 1 : 0, c];
  }
  if (s.sp - s.d0 >= SV_DAYN) { s.d0 = s.sp; s.n0 = svNet(s); }
  return hit;
}
const svNew = () => { const v = crypto.getRandomValues(new Uint32Array(4)); const s = { r: [v[0] | 0, v[1] | 0, v[2] | 0, v[3] | 1], p: 0, n: 0, pd: 0, sp: 0, d0: 0, n0: 0, h: 0, ru: 0, ic: 0, pk: 0, cp: 0 }; for (let i = 0; i < 20; i++) rnd(s); return s; };
const svAgg = s => ({ net: Math.round(svNet(s) * 100) / 100, sp: s.sp, p: s.p, ic: s.ic });
const lastDraw = new Map();
// hit pace (logged only, for the admin page): how long the page spent on each hit before it asked for spins past it.
//  k = 'c' charge, 'C' charge -> RUSH, 'z' 3000, 'R' 7500 + RUSH; n = ST hits of the RUSH, u = extra-3000 wins.
//  m = 's' when the hit was the last spin of one request and the next spins came in a later request (dt = time between them),
//      'b' when the page played past the hit before reporting it (dt = time since its previous request: an upper bound)
// manipulation attempts (logged only, never blocked): requests the page itself never sends
//  'attempt: legacy record'  - a device that plays server-wallet runs sends a page-made record (/rec with a run token)
//  'attempt: unplayed spins' - /draw or /end2 claims spins the server never sent (pos beyond the issued spins)
//  'attempt: other device run' - a run token of another device
//  each kind once per device per 10 minutes (per isolate)
const attLast = new Map();
async function attempt(db, req, now, id, nick, why, data) {
  const k = id + '|' + why; if (now - (attLast.get(k) || 0) < 600000) return; attLast.set(k, now); if (attLast.size > 5000) attLast.clear();
  const ip = req.headers.get('CF-Connecting-IP');
  await db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, nick, 'attempt: ' + why, JSON.stringify(data || {}), ip ? await hash('ip:' + ip) : '').run();
}
const hitKind = x => { const ru = x[1], c = x[2]; let n = 0, u = 0; for (const r of c) if (r[0] >= 0) { n++; u += r[1]; } return [ru ? (x[0] === 'z' ? 'R' : 'C') : x[0], n, u]; };
const plausible = (cash, prof, ichi, spins, row, now) => {
  if (ichi % 300 !== 0 || ichi > 200000) return false;
  if (cash > Math.max(prof, row ? row.prof : 0)) return false;   // cash-out can never exceed the peak profit
  if (prof > 0 && prof > 3.72 * ichi * (spins / 70 + 2)) return false;
  if (row && spins > row.spins) { const min = Math.max(0, (now - (row.ts || 0)) / 60000); if (spins - row.spins > min * 80000 + 8000) return false; }
  return true;
};
// log a failed check and block the device (hides its existing rows too)
async function block(db, id, nick, why, data, ip, now) {
  await db.batch([
    db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, nick, why, JSON.stringify(data), ip ? await hash('ip:' + ip) : ''),
    db.prepare('INSERT INTO dev (id, nick, nts, cash, prof, ichi, spins, ts, ban) VALUES (?, ?, 0, 0, 0, 0, 0, ?, 1) ON CONFLICT(id) DO UPDATE SET ban = 1').bind(id, nick, now),
  ]);
  top = null;
}
const hash = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].slice(0, 5).map(b => b.toString(16).padStart(2, '0')).join('');
let ready = false, top = null, topAt = 0;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS dev (id TEXT PRIMARY KEY, nick TEXT, nts INTEGER, prof INTEGER, ichi INTEGER, spins INTEGER, ts INTEGER)'),
    ...COLS.filter(c => c !== 'cash').map(c => db.prepare(`CREATE INDEX IF NOT EXISTS dev_${c} ON dev (${c} DESC)`)),
  ]);
  for (const c of ['cash', 'live', 'lts', 'lsp', 'ban', 'rt', 'rs0', 'sv']) { try { await db.prepare(`ALTER TABLE dev ADD COLUMN ${c} INTEGER DEFAULT 0`).run(); } catch (e) {} }   // added later: fails harmlessly once the column exists
  await db.batch([db.prepare('CREATE INDEX IF NOT EXISTS dev_cash ON dev (cash DESC)'), db.prepare('DROP INDEX IF EXISTS dev_lts'), db.prepare('CREATE INDEX IF NOT EXISTS dev_live ON dev (live DESC) WHERE lts > 0')]);
  await db.batch([db.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)'), db.prepare('CREATE TABLE IF NOT EXISTS snap (ts INTEGER PRIMARY KEY, j TEXT)'), db.prepare('CREATE TABLE IF NOT EXISTS cheat (ts INTEGER, id TEXT, nick TEXT, why TEXT, data TEXT, ip TEXT)'), db.prepare('CREATE TABLE IF NOT EXISTS run (rid TEXT PRIMARY KEY, id TEXT, s TEXT, ts INTEGER)'), db.prepare('CREATE TABLE IF NOT EXISTS hof (sn TEXT, b TEXT, r INTEGER, n TEXT, v INTEGER, h TEXT, PRIMARY KEY (sn, b, r))'), db.prepare('CREATE TABLE IF NOT EXISTS pace (ts INTEGER, id TEXT, nick TEXT, k TEXT, n INTEGER, u INTEGER, dt INTEGER, m TEXT)'), db.prepare('CREATE TABLE IF NOT EXISTS cout (ts INTEGER, id TEXT, nick TEXT, cash INTEGER, vis INTEGER, hit INTEGER, nx INTEGER)')]);
  try { await db.prepare('ALTER TABLE dev ADD COLUMN rid TEXT').run(); } catch (e) {}
  try { const w = await db.prepare("SELECT v FROM meta WHERE k = 'badw'").first(); BADX = w ? JSON.parse(w.v) : []; } catch (e) {}
  ready = true;
}
// rank of every finished row (live cash rows are left out) -> {board: {hash: rank}}
const xrow = (b, r) => r.l && (b === 'cash' || r.x);   // a separate row for a run in progress (cash: every live row; spins: a run below the record)
const rankMap = t => { const o = {}; for (const b of BOARDS) { o[b] = {}; (t[b] || []).forEach((r, i) => { if (!xrow(b, r) && !(r.h in o[b])) o[b][r.h] = i + 1; }); } return o; };
let old = null, oldAt = 0;
async function oldRanks(db, now) {   // the snapshot taken about 24 h ago (cached for 5 min)
  if (oldAt && now - oldAt < 300000) return old;
  const r = await db.prepare('SELECT j FROM snap WHERE ts <= ? ORDER BY ts DESC LIMIT 1').bind(now - DAY).first();
  old = r ? JSON.parse(r.j) : null; oldAt = now;
  return old;
}
async function getTop(db, now) {
  if (top && now - topAt < TTL) return top;
  const res = await db.batch(COLS.map(c => db.prepare(`SELECT id, nick n, ${c} v FROM dev WHERE ${c} > 0 AND ban = 0 ORDER BY ${c} DESC LIMIT 100`)));
  const t = {};
  for (let k = 0; k < COLS.length; k++) t[COLS[k]] = await Promise.all(res[k].results.map(async r => ({ n: r.n, v: r.v, h: await hash(r.id) })));
  // cash list: add every run in progress (live, until the player cashes out or busts), marked l:1
  const lv = (await db.prepare('SELECT id, nick n, live v FROM dev WHERE lts > 0 AND live > 0 AND ban = 0 ORDER BY live DESC LIMIT 100').all()).results;
  if (lv.length) t.cash = t.cash.concat(await Promise.all(lv.map(async r => ({ n: r.n, v: r.v, h: await hash(r.id), l: 1 })))).sort((a, b) => b.v - a.v).slice(0, 100);
  // spins list: a run in progress that holds the record marks the best row; one below the record gets its own row
  const ls = (await db.prepare('SELECT id, nick n, lsp, spins FROM dev WHERE lts > 0 AND lsp > 0 AND ban = 0 ORDER BY live DESC LIMIT 500').all()).results;
  if (ls.length) {
    const on = new Map(); for (const r of ls) on.set(await hash(r.id), r);
    for (const r of t.spins) { const x = on.get(r.h); if (x && x.lsp >= x.spins) r.l = 1; }
    const extra = []; for (const [h, x] of on) if (x.lsp < x.spins) extra.push({ n: x.n, v: x.lsp, h, l: 1, x: 1 });
    if (extra.length) t.spins = t.spins.concat(extra).sort((a, b) => b.v - a.v).slice(0, 100);
  }
  const O = await oldRanks(db, now);
  if (O) { t.old = 1; for (const b of BOARDS) for (const r of t[b]) if (!xrow(b, r) && O[b] && O[b][r.h]) r.o = O[b][r.h]; }
  top = t; topAt = now;
  return t;
}

// ── 이번 시즌 총 파산 횟수(2026-12-07): 판이 '더는 한 번도 못 돌리는 상태'로 끝날 때 1 올림(판마다 한 번, s.bk). meta 'bust' · 시즌이 바뀌면 지움 · /rank 의 bust ──
const bustInc = db => db.prepare("INSERT INTO meta (k, v) VALUES ('bust', '1') ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT)");
let bustN = 0, bustAt = 0;
async function bustGet(db, now) { if (bustAt && now - bustAt < TTL) return bustN; const m = await db.prepare("SELECT v FROM meta WHERE k = 'bust'").first(); bustN = m ? (+m.v || 0) : 0; bustAt = now; return bustN; }
// ── 업장 수익(2026-12-08): 플레이어 수지(svNet, 구슬)의 반대를 meta 'house' 에 모음. /draw · /end2 가 그 요청에서 판 수지가 변한 만큼 이미 쓰는 묶음에 한 줄 더함.
//    시즌이 바뀌면 0. /rank 의 house = 엔(구슬당 3.57엔), 읽기는 1분에 한 번(TTL). 처음 한 번은 이번 시즌에 움직인 판들 + 지워진 파산 판(시작 자금 전부)으로 채움(지워진 익절·포기 판은 빠짐) ──
const HOUSE_YEN = 3.57;
const houseAdd = (db, d) => db.prepare("UPDATE meta SET v = CAST(CAST(v AS REAL) + ? AS TEXT) WHERE k = 'house'").bind(d);
let houseN = 0, houseAt = 0;
async function houseGet(db, now) {
  if (houseAt && now - houseAt < TTL) return houseN;
  let m = await db.prepare("SELECT v FROM meta WHERE k = 'house'").first();
  if (!m) {
    const d = new Date(now + 9 * HOUR), t0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 9 * HOUR;
    const rs = (await db.prepare('SELECT s FROM run WHERE ts >= ?').bind(t0).all()).results; let v = 0;
    let bk = 0; for (const r of rs) { try { const s = JSON.parse(r.s); if (s.e !== 2) v -= svNet(s); if (s.bk) bk++; } catch (e) { } }
    const bm = await db.prepare("SELECT v FROM meta WHERE k = 'bust'").first(); v += Math.max(0, (bm ? +bm.v || 0 : 0) - bk) * SV_BAL0;      /* 이미 지워진 파산한 판: 시작 자금을 다 잃은 것으로 셈 */
    await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('house', ?)").bind(String(v)).run();
    m = await db.prepare("SELECT v FROM meta WHERE k = 'house'").first();
  }
  houseN = Math.round((m ? +m.v || 0 : 0) * HOUSE_YEN); houseAt = now; return houseN;
}
// ── device row from the run state the server holds: live profit, spins of this run, and the bests it beats ──
const DEV_EVERY = 10000;
function devUpd(db, row, s, id, now, end, cash) {
  const ph = s.ph, live = Math.round(svNet(s) * 4), lv = ph ? Math.round((svNet(s) - ph.gg * SV_KEEP) * 4) : live, sp = ph ? s.sp - ph.csp : s.sp, pk = ph ? ph.pk0 : s.pk, ic = ph ? ph.ic0 : s.ic;   // a hit still being shown counts once it is over
  const set = ['live = ?', 'lts = ?', 'lsp = ?'], val = [end ? 0 : lv, end ? 0 : now, end ? 0 : sp];
  if (cash > (row.cash || 0)) { set.push('cash = ?'); val.push(cash); }
  if (pk > row.prof) { set.push('prof = ?'); val.push(pk); }
  if (ic > row.ichi) { set.push('ichi = ?'); val.push(ic); }
  if (sp > row.spins) { set.push('spins = ?', 'ts = ?'); val.push(sp, now); }
  return db.prepare(`UPDATE dev SET ${set.join(', ')} WHERE id = ?`).bind(...val, id);
}
// runs whose last steps were not written to the device row yet (the page stopped within DEV_EVERY of a write): write them now
async function devFlush(db, now) {
  const rs = (await db.prepare('SELECT r.s, r.ts rts, d.id, d.cash, d.prof, d.ichi, d.spins FROM run r JOIN dev d ON d.id = r.id AND d.rid = r.rid WHERE d.ban = 0 AND d.lts > 0 AND r.ts > d.lts AND r.ts > ?').bind(now - DAY).all()).results;
  const W = [];
  for (const r of rs) { let s; try { s = JSON.parse(r.s) } catch (e) { continue } if (s.e) continue; W.push(devUpd(db, r, s, r.id, r.rts, false, 0)); }
  if (W.length) await db.batch(W);
}
// ── monthly seasons (KST): the lists hold the current month's records only ──
//  at the first request or cron tick of a new month: runs in progress are fixed at the value the server holds (the live profit counts
//  as a cash-out), every run is ended (the page then resets its challenge), the top 3 of each list go to the hall of fame (table hof),
//  and all records are cleared for the new season. GET /hof -> {seasons: [{sn, cash: [{r,n,v,h}], spins: [...], ichi: [...]}]}, newest first
const snOf = t => { const d = new Date(t + 9 * HOUR); return String(d.getUTCFullYear() % 100).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0'); };
let SN = '';
async function season(db, now) {
  const cur = snOf(now);
  if (SN === cur) return;
  const m = await db.prepare("SELECT v FROM meta WHERE k = 'season'").first();
  if (!m) { await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('season', ?)").bind(JSON.stringify(cur)).run(); SN = cur; return; }
  const was = JSON.parse(m.v);
  if (was === cur) { SN = cur; return; }
  const claim = await db.prepare("UPDATE meta SET v = ? WHERE k = 'season' AND v = ?").bind(JSON.stringify(cur), m.v).run();
  if (!claim || !claim.meta || claim.meta.changes !== 1) { SN = cur; return; }   // another isolate is closing the season
  await devFlush(db, now);
  await db.prepare("UPDATE run SET s = json_set(s, '$.e', 2) WHERE json_extract(s, '$.e') IS NULL").run();
  await db.prepare('UPDATE dev SET cash = live WHERE lts > 0 AND live > cash').run();
  for (const b of BOARDS) {
    const rows = (await db.prepare(`SELECT id, nick, ${b} v FROM dev WHERE ${b} > 0 AND ban = 0 ORDER BY ${b} DESC LIMIT 3`).all()).results;
    for (let i = 0; i < rows.length; i++) await db.prepare('INSERT OR IGNORE INTO hof (sn, b, r, n, v, h) VALUES (?, ?, ?, ?, ?, ?)').bind(was, b, i + 1, rows[i].nick, rows[i].v, await hash(rows[i].id)).run();
  }
  await db.batch([
    db.prepare('UPDATE dev SET cash = 0, prof = 0, ichi = 0, spins = 0, live = 0, lts = 0, lsp = 0'),
    db.prepare('DELETE FROM snap'),
    db.prepare("DELETE FROM meta WHERE k = 'st'"),
    db.prepare("DELETE FROM meta WHERE k = 'bust'"),
    db.prepare("UPDATE meta SET v = '0' WHERE k = 'house'"),
  ]);
  SN = cur; top = null; old = null; oldAt = 0; bustAt = 0; houseAt = 0;
}
// cron: ranking news + hourly snapshot
async function tick(env) {
  const db = env.DB; await init(db);
  const now = Date.now(); await devFlush(db, now); await season(db, now); top = null;
  // existing runs in progress that break the run rule (recorded before the rule existed) are blocked too
  const bad = (await db.prepare('SELECT id, nick, live, lsp, prof, ichi, spins FROM dev WHERE lts > 0 AND lsp > 0 AND ban = 0 AND sv = 0 AND live > 4 * (100000 + 1200 * lsp)').all()).results;
  for (const r of bad) await block(db, r.id, r.nick, 'run(live, existing)', r, '', now);
  const t = await getTop(db, now);
  const m = await db.prepare("SELECT v FROM meta WHERE k = 'st'").first();
  const st = m ? JSON.parse(m.v) : {};
  const prev = st.prev || null, sent = st.sent || {};
  let ev = (st.ev || []).filter(e => now - e.t < HOUR);
  const cur = {}, fresh = [];
  for (const b of BOARDS) {
    const L = t[b] || [], M = {}, P = prev && prev[b], big = L.length >= 30;
    L.forEach((r, i) => { const k = r.h + (xrow(b, r) ? 'L' : ''); if (!(k in M)) M[k] = i + 1; });
    cur[b] = M;
    if (!P) continue;
    L.forEach((r, i) => {
      const rank = i + 1, k = r.h + (xrow(b, r) ? 'L' : ''), was = P[k];
      if (M[k] !== rank) return;
      const x = b === 'cash' && !r.l && was === undefined && P[r.h + 'L'] !== undefined ? 1 : 0;   // a run in progress was just cashed out
      const tag = '|' + (r.l ? 'L' : '') + (x ? 'X' : '');
      let dk = null, kind = null;
      if (rank <= 3 && (was === undefined || was > rank)) { dk = b + '|' + r.h + '|' + rank + tag; kind = 3; }
      else if (rank <= 10 && big && (was === undefined || was > 10)) { dk = b + '|' + r.h + '|10' + tag; kind = 10; }
      if (dk && !(sent[dk] && now - sent[dk] < DAY)) { sent[dk] = now; fresh.push({ t: now, b, k: kind, r: rank, n: r.n, v: r.v, h: r.h, l: r.l ? 1 : 0, x }); }
    });
  }
  for (const k in sent) if (now - sent[k] >= DAY) delete sent[k];
  if (fresh.length) {
    ev = ev.concat(fresh).slice(-40);
    if (env.EV) await env.EV.put('rank_ev.json', JSON.stringify({ now, ev }), { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' } });
  }
  if (!st.snapAt || now - st.snapAt >= HOUR) {
    await db.batch([db.prepare('INSERT OR REPLACE INTO snap (ts, j) VALUES (?, ?)').bind(now, JSON.stringify(rankMap(t))), db.prepare('DELETE FROM snap WHERE ts < ?').bind(now - DAY - 3 * HOUR), db.prepare('DELETE FROM pace WHERE ts < ?').bind(now - 30 * DAY), db.prepare('DELETE FROM cout WHERE ts < ?').bind(now - 90 * DAY)]);
    st.snapAt = now;
  }
  const next = JSON.stringify({ prev: cur, sent, ev, snapAt: st.snapAt });
  if (!m || m.v !== next) await db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('st', ?)").bind(next).run();
}

// ── admin page (site URL + #admin) ──
//  POST /adm/login {pw} -> {ok, t} token for 30 days. The password is checked against its SHA-256 only.
//       wrong passwords: 5 per IP per hour, 30 in total per hour, then every login is refused until the hour passes
//  POST /adm {t, op, ...}: stats | live | find {q} | dev {id} | cheat | ban {id, v} | clear {id, cols} | nick {id, nick} | words | addword {w} | delword {w}
const ADM_HASH = '3860c980e5ce5a4a9fbcac9840caa58acfafaaaf0d146296d0cae3b136dd86de';
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const metaGet = async (db, k) => { const r = await db.prepare('SELECT v FROM meta WHERE k = ?').bind(k).first(); return r ? JSON.parse(r.v) : null; };
const metaSet = (db, k, v) => db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').bind(k, JSON.stringify(v)).run();
async function admin(req, db, url, b, now) {
  if (url.pathname === '/adm/login') {
    const ip = await hash('ip:' + (req.headers.get('CF-Connecting-IP') || '')), kI = 'af:' + ip, hr = Math.floor(now / HOUR);
    const fi = await metaGet(db, kI), fa = await metaGet(db, 'af:all');
    const nI = fi && fi.h === hr ? fi.n : 0, nA = fa && fa.h === hr ? fa.n : 0;
    if (nI >= 5 || nA >= 30) return out({ ok: false, error: 'locked', wait: (hr + 1) * HOUR - now }, 429);
    if ((await sha('g999adm:' + String(b.pw || ''))) !== ADM_HASH) {
      await metaSet(db, kI, { h: hr, n: nI + 1 }); await metaSet(db, 'af:all', { h: hr, n: nA + 1 });
      await db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, '', '', 'admin login failed', JSON.stringify({ n: nI + 1 }), ip).run();
      return out({ ok: false, error: 'pw', left: 4 - nI }, 403);
    }
    const t = [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, '0')).join('');
    await metaSet(db, 'at:' + await sha(t), { exp: now + 30 * DAY });
    await db.prepare("DELETE FROM meta WHERE k LIKE 'at:%' AND json_extract(v, '$.exp') < ?").bind(now).run();
    return out({ ok: true, t });
  }
  const tk = /^[0-9a-f]{48}$/.test(String(b.t || '')) ? await metaGet(db, 'at:' + await sha(b.t)) : null;
  if (!tk || tk.exp < now) return out({ ok: false, error: 'auth' }, 401);
  const op = String(b.op || ''), id = String(b.id || '');
  const COLSX = 'id, nick, nts, cash, prof, ichi, spins, ts, live, lts, lsp, ban, sv, rid';
  const log = (why, data) => db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, (SELECT nick FROM dev WHERE id = ?), ?, ?, ?)').bind(now, id, id, why, JSON.stringify(data || {}), 'admin').run();
  if (op === 'stats') {
    const q = async sql => (await db.prepare(sql).bind(now - DAY, now - 600000).first());
    const r = await q("SELECT count(*) dev, sum(ban) ban, sum(CASE WHEN ts > ?1 THEN 1 ELSE 0 END) day, sum(CASE WHEN lts > ?2 THEN 1 ELSE 0 END) live, sum(sv) sv FROM dev");
    const c = await db.prepare('SELECT count(*) n FROM cheat WHERE ts > ?').bind(now - DAY).first();
    const runs = await db.prepare('SELECT count(*) n FROM run WHERE ts > ?').bind(now - DAY).first();
    return out({ ok: true, r, cheat24: c.n, runs24: runs.n });
  }
  if (op === 'live') return out({ ok: true, rows: (await db.prepare(`SELECT ${COLSX} FROM dev WHERE lts > ? ORDER BY live DESC LIMIT 200`).bind(now - 15 * 60000).all()).results });
  if (op === 'find') { const v = String(b.q || '').slice(0, 20); return out({ ok: true, rows: (await db.prepare(`SELECT ${COLSX} FROM dev WHERE nick LIKE ? OR id = ? ORDER BY spins DESC LIMIT 100`).bind('%' + v + '%', v).all()).results }); }
  if (op === 'top') { const c = ['cash', 'prof', 'ichi', 'spins'].includes(b.col) ? b.col : 'spins'; return out({ ok: true, rows: (await db.prepare(`SELECT ${COLSX} FROM dev ORDER BY ${c} DESC LIMIT 100`).all()).results }); }
  if (op === 'cheat') return out({ ok: true, rows: (await db.prepare('SELECT ts, id, nick, why, data, ip FROM cheat ORDER BY ts DESC LIMIT 300').all()).results });
  if (!ID.test(id) && ['ban', 'clear', 'nick'].includes(op)) return out({ ok: false, error: 'id' }, 400);
  if (op === 'ban') { const v = b.v ? 1 : 0; await db.prepare('UPDATE dev SET ban = ?' + (v ? ', live = 0, lts = 0, lsp = 0' : '') + ' WHERE id = ?').bind(v, id).run(); await log(v ? 'manual ban (admin)' : 'manual unban (admin)'); top = null; return out({ ok: true }); }
  if (op === 'clear') {
    const cs = (Array.isArray(b.cols) ? b.cols : []).filter(c => ['cash', 'prof', 'ichi', 'spins', 'live'].includes(c));
    if (!cs.length) return out({ ok: false, error: 'cols' }, 400);
    const old = await db.prepare(`SELECT ${COLSX} FROM dev WHERE id = ?`).bind(id).first();
    await db.prepare(`UPDATE dev SET ${cs.map(c => c === 'live' ? 'live = 0, lts = 0, lsp = 0' : c + ' = 0').join(', ')} WHERE id = ?`).bind(id).run();
    await log('records cleared (admin)', { cols: cs, old }); top = null; return out({ ok: true });
  }
  if (op === 'nick') {
    const n = String(b.nick || '');
    if (!NICK.test(n)) return out({ ok: false, error: 'bad nick' }, 400);
    if (await nickTaken(db, n, id)) return out({ ok: false, error: 'taken' }, 409);
    await log('nick changed (admin)', { to: n }); await db.prepare('UPDATE dev SET nick = ? WHERE id = ?').bind(n, id).run(); top = null; return out({ ok: true });
  }
  if (op === 'pace') {   // hit pace per kind: count, fastest, 5th percentile, median (separate samples only) + the fastest samples
    const days = Math.min(30, Math.max(1, int(b.days, 1, 30) || 7));
    const rows = (await db.prepare("SELECT ts, id, nick, k, n, u, dt, m FROM pace WHERE ts > ? ORDER BY dt LIMIT 20000").bind(now - days * DAY).all()).results;
    const G = new Map();
    for (const r of rows) { const key = r.k === 'R' || r.k === 'C' ? r.k + Math.min(r.n, 5) : r.k; if (!G.has(key)) G.set(key, { key, s: [], b: 0, fast: [] }); const g = G.get(key); if (r.m === 's') { g.s.push(r.dt); if (g.fast.length < 12 && !g.fast.some(f => f.id === r.id)) g.fast.push({ ts: r.ts, nick: r.nick, id: r.id, dt: r.dt, n: r.n, u: r.u }); } else g.b++; }
    const q = (a, f) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : null;
    return out({ ok: true, days, groups: [...G.values()].map(g => ({ key: g.key, n: g.s.length, b: g.b, min: q(g.s, 0), p5: q(g.s, 0.05), med: q(g.s, 0.5), fast: g.fast })) });
  }
  if (op === 'cout') {   // cash-outs per device: how often there was no hit in what the page could already see, against what chance gives
    const rows = (await db.prepare('SELECT ts, id, nick, cash, vis, hit, nx FROM cout WHERE ts > ? ORDER BY ts DESC LIMIT 5000').bind(now - 90 * DAY).all()).results;
    const P1 = PZ + PC, G = new Map();
    for (const r of rows) { if (!G.has(r.id)) G.set(r.id, { id: r.id, nick: r.nick, n: 0, miss: 0, exp: 0, v: 0, cash: 0, last: r.ts }); const g = G.get(r.id), q = Math.pow(1 - P1, r.vis); g.n++; g.cash += r.cash; g.exp += q; g.v += q * (1 - q); if (r.hit < 0) g.miss++; }
    const devs = [...G.values()].map(g => ({ id: g.id, nick: g.nick, n: g.n, miss: g.miss, exp: +g.exp.toFixed(2), z: g.v > 0 ? +((g.miss - g.exp) / Math.sqrt(g.v)).toFixed(2) : 0, cash: g.cash, last: g.last })).sort((a, b) => b.z - a.z || b.n - a.n);
    return out({ ok: true, devs, recent: rows.slice(0, 100) });
  }
  if (op === 'words') return out({ ok: true, base: BADWORDS, extra: BADX });
  if (op === 'addword' || op === 'delword') {
    const w = String(b.w || '').trim().toLowerCase().slice(0, 12);
    if (!w) return out({ ok: false, error: 'word' }, 400);
    BADX = op === 'addword' ? [...new Set(BADX.concat([w]))] : BADX.filter(x => x !== w);
    await metaSet(db, 'badw', BADX);
    return out({ ok: true, extra: BADX });
  }
  return out({ ok: false, error: 'op' }, 400);
}
export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(tick(env)); },
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: H });
    const url = new URL(req.url), db = env.DB;
    if (!db) return out({ error: 'no db' }, 500);
    await init(db);
    const now = Date.now();
    await season(db, now);
    if (req.method === 'GET' && url.pathname === '/hof') {
      const rows = (await db.prepare('SELECT sn, b, r, n, v, h FROM hof ORDER BY sn DESC, b, r').all()).results, S = new Map();
      for (const x of rows) { if (!S.has(x.sn)) S.set(x.sn, { sn: x.sn, cash: [], spins: [], ichi: [] }); const o = S.get(x.sn); if (o[x.b]) o[x.b].push({ r: x.r, n: x.n, v: x.v, h: x.h }); }
      return out({ ok: true, sn: snOf(now), seasons: [...S.values()] });
    }
    if (req.method === 'GET' && url.pathname === '/tick' && url.searchParams.get('k') === TICK_KEY) {   // health check of the cron job: runs it once and reports
      try { await tick(env); const m = await db.prepare("SELECT length(v) l FROM meta WHERE k = 'st'").first(); return out({ ok: true, st: m ? m.l : 0, ev: !!env.EV }); } catch (e) { return out({ ok: false, err: String(e && e.stack || e) }, 500); }
    }
    if (req.method === 'GET' && url.pathname === '/rank') {
      const o = Object.assign({ now, sn: snOf(now), bust: await bustGet(db, now), house: await houseGet(db, now) }, await getTop(db, now));
      const id = url.searchParams.get('id') || '';
      if (ID.test(id)) {
        const row = await db.prepare('SELECT nick, nts, cash, live, lts, lsp, prof, ichi, spins FROM dev WHERE id = ?').bind(id).first();
        if (row) { o.me = row; if (o.old) { const O = await oldRanks(db, now), h = await hash(id); o.meO = {}; for (const b of BOARDS) if (O && O[b] && O[b][h]) o.meO[b] = O[b][h]; } }
      }
      return out(o);
    }
    if (req.method !== 'POST') return out({ error: 'not found' }, 404);
    let b; try { b = await req.json(); } catch (e) { return out({ error: 'bad json' }, 400); }
    if (url.pathname === '/adm' || url.pathname === '/adm/login') return admin(req, db, url, b || {}, now);
    const id = String(b.id || ''), nick = String(b.nick || '');
    if (!ID.test(id) || !NICK.test(nick)) return out({ error: 'bad id or nick' }, 400);
    const row = await db.prepare('SELECT nick, nts, cash, live, lts, lsp, prof, ichi, spins, ts, ban, rid, rt, rs0, sv FROM dev WHERE id = ?').bind(id).first();
    if ((url.pathname === '/nick' || url.pathname === '/start') && (!row || row.nick !== nick)) {
      if (badNick(nick)) return out({ ok: false, error: 'bad nick' }, 400);
      if (await nickTaken(db, nick, id)) return out({ ok: false, error: 'taken' }, 409);
    }
    if (url.pathname === '/start') {   // new run: token, start time and the run's spins at that moment
      if (!b.sv) return out({ ok: false, error: 'update' }, 426);   // pages without the server wallet must reload
      const rid = [...crypto.getRandomValues(new Uint8Array(9))].map(x => x.toString(16).padStart(2, '0')).join(''), s0 = 0;
      await db.prepare('INSERT INTO run (rid, id, s, ts) VALUES (?, ?, ?, ?)').bind(rid, id, JSON.stringify(svNew()), now).run();
      await db.prepare('DELETE FROM run WHERE id = ? AND rid <> ?').bind(id, rid).run();   // one run per device
      if (row && row.ban) return out({ ok: true, rid });   // blocked: the game works, nothing is ranked
      const ip = req.headers.get('CF-Connecting-IP');
      if (ip) { const ih = await hash('ip:' + ip), hit = await db.prepare('SELECT nick FROM cheat WHERE ip = ? AND ts > ? LIMIT 1').bind(ih, now - 7 * DAY).first(); if (hit) await db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, nick, 'ip-link (logged only)', JSON.stringify({ same_ip_as: hit.nick }), ih).run(); }
      if (!row) await db.prepare('INSERT INTO dev (id,nick,nts,cash,prof,ichi,spins,ts,rid,rt,rs0,sv) VALUES (?,?,0,0,0,0,0,?,?,?,?,1)').bind(id, nick, now, rid, now, s0).run();
      else await db.prepare('UPDATE dev SET rid = ?, rt = ?, rs0 = ?, sv = 1, live = 0, lts = 0, lsp = 0 WHERE id = ?').bind(rid, now, s0, id).run();
      return out({ ok: true, rid });
    }
    if (url.pathname === '/draw' || url.pathname === '/end2') {
      const rid = String(b.rid || ''), end = url.pathname === '/end2';
      const run = /^[0-9a-f]{18}$/.test(rid) ? await db.prepare('SELECT s FROM run WHERE rid = ? AND id = ?').bind(rid, id).first() : null;
      if (!run) { if (/^[0-9a-f]{18}$/.test(rid) && await db.prepare('SELECT 1 FROM run WHERE rid = ? AND id <> ?').bind(rid, id).first()) await attempt(db, req, now, id, nick, 'other device run', { rid }); return out({ ok: false, error: 'run' }, 409); }
      const s = JSON.parse(run.s), n0 = svNet(s);      /* 업장 수익: 이 요청 전 판 수지 */
      if (s.e) return out({ ok: false, error: 'ended', why: s.e === 2 ? 'season' : '', a: svAgg(s) }, 409);
      if (!end) { const t0 = lastDraw.get(id) || 0; if (now - t0 < 700) return out({ ok: false, error: 'slow' }, 429); }
      lastDraw.set(id, now); if (lastDraw.size > 5000) lastDraw.clear();
      const pos0 = int(b.pos, 0, 1e12) || 0;
      if (pos0 > s.n) await attempt(db, req, now, id, nick, 'unplayed spins', { pos: pos0, issued: s.n, played: s.p, path: url.pathname });
      const pos = Math.min(Math.max(pos0, s.p), s.n);
      // hit shown only in part: the last hit the page drew stays pending (s.ph) until the page says it was shown to the end (hp.d) or plays past it.
      // A page reloaded in the middle of a hit reports what it had paid out by then (hp.cut): only that counts, the rest of the hit is void.
      const hp = b.hp && typeof b.hp === 'object' ? { i: int(b.hp.i, 0, 1e12), g: int(b.hp.g, 0, 1e7) || 0, s: int(b.hp.s, 0, 1e6) || 0, d: !!b.hp.d, cut: !!b.hp.cut } : null;
      const cutHit = () => { const ph = s.ph, paid = Math.min(ph.gg, hp.g), ssp = Math.min(ph.csp, hp.s); s.pd -= ph.gg - paid; s.sp -= ph.csp - ssp; s.ic = Math.max(ph.ic0, Math.round(paid)); s.pk = Math.max(ph.pk0, Math.round(svNet(s) * 4)); cutLog = { i: ph.i, gg: Math.round(ph.gg), paid, csp: ph.csp, ssp }; s.ph = null; };
      let cutLog = null;
      if (s.ph && hp && hp.i === s.ph.i) { if (hp.cut) cutHit(); else if (hp.d) s.ph = null; }
      if (s.ph && Math.max(int(b.pos, 0, 1e12) || 0, b.skip ? s.p + 1 : 0) > s.ph.i + 1) s.ph = null;   // played past it: shown to the end
      const p0 = s.p, got = [];
      while (s.p < pos && svCan(s)) { const x = svStep(s); if (x) got.push([s.p, x, s._lh]); }
      const h = [];
      let from = s.p;
      if (!end && b.skip) { let k = 0; while (svCan(s) && k++ < 200000) { const x = svStep(s); if (x) { h.push([s.p - 1].concat(x)); got.push([s.p, x, s._lh]); break; } } }
      const smp = [];
      if (s.lh && s.p > s.lh.p) { smp.push(s.lh.k.concat([now - s.lh.t, 's'])); s.lh = null; }
      for (const [q, x] of got) { if (q === s.p && !end) s.lh = { t: now, p: q, k: hitKind(x) }; else if (s.lt) smp.push(hitKind(x).concat([now - s.lt, 'b'])); }
      if (got.length && got[got.length - 1][0] === s.p) { const [q, x, L] = got[got.length - 1]; let csp = 0; for (const r of x[2]) csp += r[0] < 0 ? 5 : r[0] + 1; s.ph = { i: q - 1, gg: L.gg, csp, ic0: L.ic0, pk0: L.pk0 }; if (hp && hp.i === q - 1) { if (hp.cut) cutHit(); else if (hp.d) s.ph = null; } }
      delete s._lh;
      s.lt = now;
      let bust = false, to = s.p;
      if (!end) { const t = svCopy(s); for (let k = 0; k < LA; k++) { if (!svCan(t)) { bust = true; break; } const x = svStep(t); if (x) h.push([t.p - 1].concat(x)); } to = t.p; s.n = Math.max(s.n, to); }
      // cash-out: what the page could already see ahead (issued but unplayed spins) and where the next hit really was. Log only; nobody is blocked
      let cout = null;
      if (end && b.quit && svNet(s) > 0) { const vis = Math.max(0, s.n - s.p), t = svCopy(s); let hit = -1, nx = -1; for (let k = 1; k <= 5000 && svCan(t); k++) { if (svStep(t)) { nx = k; if (k <= vis) hit = k; break; } } cout = { vis, hit, nx }; }
      const bk = end && !s.e && !b.quit && !svCan(s) && !s.bk; if (bk) s.bk = 1;   // 파산으로 끝난 판(익절·포기·시즌 종료 아님)
      if (end) s.e = 1;
      const live = Math.round(svNet(s) * 4), cash = end && b.quit && live > 0 ? live : 0;
      const W = [db.prepare('UPDATE run SET s = ?, ts = ? WHERE rid = ?').bind(JSON.stringify(s), now, rid)];
      if (bk && row && !row.ban) { W.push(bustInc(db)); bustAt = 0; }
      { const dh = n0 - svNet(s); if (Math.abs(dh) > 1e-6) W.push(houseAdd(db, dh)); }
      if (cout && cash) W.push(db.prepare('INSERT INTO cout (ts, id, nick, cash, vis, hit, nx) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(now, id, row ? row.nick : nick, cash, cout.vis, cout.hit, cout.nx));
      if (cutLog) W.push(db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, row ? row.nick : nick, 'hit cut by reload (info)', JSON.stringify(cutLog), ''));
      for (const x of smp) W.push(db.prepare('INSERT INTO pace (ts, id, nick, k, n, u, dt, m) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(now, id, row ? row.nick : nick, x[0], x[1], x[2], x[3], x[4]));
      // the device row (what the lists show) is written at most every DEV_EVERY while a run goes on; the run state above is written every time.
      // whatever is held back is written by the next request, or by the cron flush if the page went away (devFlush)
      if (row && !row.ban && row.rid === rid && (end || cash || !(row.lts > 0 && now - row.lts < DEV_EVERY))) W.push(devUpd(db, row, s, id, now, end, cash));
      await db.batch(W);
      return out(end ? { ok: true, cash, a: svAgg(s) } : { ok: true, from, n: to - from, h, bust, a: svAgg(s) });
    }
    if (url.pathname === '/nick') {
      if (!row) {
        await db.prepare('INSERT INTO dev (id,nick,nts,cash,prof,ichi,spins,ts) VALUES (?,?,0,0,0,0,0,?)').bind(id, nick, now).run();
        return out({ ok: true, nick, nts: 0 });
      }
      if (row.nick === nick) return out({ ok: true, nick, nts: row.nts });
      if (row.nts && now - row.nts < DAY) return out({ ok: false, nick: row.nick, nts: row.nts, wait: row.nts + DAY - now });
      await db.prepare('UPDATE dev SET nick = ?, nts = ? WHERE id = ?').bind(nick, now, id).run();
      return out({ ok: true, nick, nts: now });
    }
    if (url.pathname === '/rec') {
      const cash = b.cash == null ? 0 : int(b.cash, 0, 100000000000), prof = int(b.prof, 0, 100000000000), ichi = int(b.ichi, 0, 100000000), spins = int(b.spins, 0, 50000000);
      const live = b.live == null ? null : int(b.live, -100000000000, 100000000000), end = !!b.end;
      // older pages do not send lsp: while a run is in progress, a rising best means this run holds the record; otherwise keep the last guess
      const lsp = b.lsp != null ? (int(b.lsp, 0, 50000000) || 0) : live === null ? 0 : (!row || spins > row.spins) ? spins : (row.lts > 0 ? (row.lsp || 0) : 0);
      if (cash === null || prof === null || ichi === null || spins === null || lsp > spins) return out({ error: 'bad numbers' }, 400);
      if (row && row.ban) return out({ ok: true, nick: row.nick });   // blocked device: ignored without telling it
      if (row && row.sv && b.rid != null) await attempt(db, req, now, id, nick, 'legacy record', { cash, prof, ichi, spins, live, lsp, end });
      if (now > LEGACY_UNTIL || !row || row.sv || b.rid == null || b.rid !== row.rid) return out({ ok: false, error: 'update' }, 426);   // page-made records: only from runs started before the server wallet
      if (!end) { const t0 = lastReq.get(id) || 0; if (now - t0 < 10000) return out({ ok: false, error: 'slow' }, 429); }
      lastReq.set(id, now); if (lastReq.size > 5000) lastReq.clear();
      if (!row && await nickTaken(db, nick, id)) return out({ ok: false, error: 'taken' }, 409);
      const runRec = live !== null || end;
      if (runRec && b.rid == null && now > GRACE) return out({ ok: false, error: 'update' }, 426);   // pages without run tokens must reload
      if (runRec && b.rid != null && (!row || b.rid !== row.rid)) return out({ ok: false, error: 'run' }, 409);   // unknown run token
      if (runRec && b.rid != null && lsp - (row.rs0 || 0) > 8000 + 30000 * (now - (row.rt || now)) / 60000) {
        await db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, nick, 'spin rate (rejected, not blocked)', JSON.stringify({ lsp, rs0: row.rs0, min: (now - row.rt) / 60000 }), '').run();
        return out({ ok: false, error: 'implausible' }, 422);
      }
      const ct = b.ct && typeof b.ct === 'object' ? { ns: int(b.ct.ns, 0, 1e9) || 0, nh: int(b.ct.nh, 0, 1e9) || 0, ss: int(b.ct.ss, 0, 1e9) || 0, sh: int(b.ct.sh, 0, 1e9) || 0 } : null;
      if (statsBad(ct)) { await block(db, id, nick, 'stats', { ct, zn: z(ct.nh, ct.ns, PN), zs: z(ct.sh, ct.ss, PS), live, cash, lsp }, req.headers.get('CF-Connecting-IP'), now); return out({ ok: true, nick: row ? row.nick : nick }); }
      const why = !plausible(cash, prof, ichi, spins, row, now) ? 'basic' : (live !== null && live > Math.max(prof, row ? row.prof : 0)) ? 'live>peak'
        : (b.lsp != null && live !== null && !runOK(live, lsp)) ? 'run(live)' : (b.lsp != null && end && cash > 0 && !runOK(cash, lsp)) ? 'run(cash)' : null;
      if (why === 'basic') { await db.prepare('INSERT INTO cheat (ts, id, nick, why, data, ip) VALUES (?, ?, ?, ?, ?, ?)').bind(now, id, nick, 'basic (rejected, not blocked)', JSON.stringify({ cash, prof, ichi, spins, live, lsp, end }), '').run(); return out({ ok: false, error: 'implausible' }, 422); }   // older loose checks: only logged, since their false-positive rate is unknown
      if (why) { await block(db, id, nick, why, { cash, prof, ichi, spins, live, lsp, end, old: row && { cash: row.cash, prof: row.prof, ichi: row.ichi, spins: row.spins } }, req.headers.get('CF-Connecting-IP'), now); return out({ ok: true, nick: row ? row.nick : nick }); }
      const lv = end ? 0 : live, lt = end ? 0 : (live !== null ? now : null);
      if (!row) await db.prepare('INSERT INTO dev (id,nick,nts,cash,live,lts,lsp,prof,ichi,spins,ts) VALUES (?,?,0,?,?,?,?,?,?,?,?)').bind(id, nick, cash, lv || 0, lt || 0, end ? 0 : lsp, prof, ichi, spins, now).run();
      else if (cash > (row.cash || 0) || prof > row.prof || ichi > row.ichi || spins > row.spins || lt !== null) {
        // write only the columns that improved, so unchanged indexes are not rewritten
        const set = [], val = [];
        if (cash > (row.cash || 0)) { set.push('cash = ?'); val.push(cash); }
        if (lt !== null) { set.push('live = ?', 'lts = ?', 'lsp = ?'); val.push(lv, lt, end ? 0 : lsp); }
        if (prof > row.prof) { set.push('prof = ?'); val.push(prof); }
        if (ichi > row.ichi) { set.push('ichi = ?'); val.push(ichi); }
        if (spins > row.spins) { set.push('spins = ?', 'ts = ?'); val.push(spins, now); }
        await db.prepare(`UPDATE dev SET ${set.join(', ')} WHERE id = ?`).bind(...val, id).run();
      }
      return out({ ok: true, nick: row ? row.nick : nick });
    }
    return out({ error: 'not found' }, 404);
  },
};
