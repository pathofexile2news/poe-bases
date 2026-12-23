// Сбор цен белых баз PoE 2 с торговой площадки GGG (trade2) для @PoEstatsBot.
// Запускается GitHub Actions по расписанию: берёт состояние у воркера, опрашивает самые просроченные базы
// (с соблюдением лимитов GGG) и отправляет обновлённые записи воркеру. Секретов в файле нет:
// адрес воркера и ключ приходят из переменных окружения WORKER_URL и PUSH_KEY (секреты репозитория).
const WORKER = (process.env.WORKER_URL || "").replace(/\/+$/, "");
const KEY = process.env.PUSH_KEY || "";
if (!WORKER || !KEY) { console.error("нет WORKER_URL / PUSH_KEY"); process.exit(1); }

const UA = "PoEstatsBot/1.0 (price tracker for a Telegram channel, contact: pathofexile2news)";
const EVERY = { S: 3600e3, A: 3 * 3600e3, B: 6 * 3600e3, C: 24 * 3600e3 };
const HOT_MS = 3 * 86400e3, SPIKE_MS = 6 * 3600e3;
const ILVL = 82, LOW = [81, 80], LOW_EVERY = 24 * 3600e3, LOW_PER_RUN = 3;
const PER_RUN = 40, PAUSE = 3500, MAX_MS = 8 * 60e3, MAX_SEARCH = 36;
// статус лотов: сначала только «Instant Buyout» (securable: можно сразу выкупить, телепорт в убежище), если лотов меньше MINLOTS — все лоты (available). c — код в записи (0 час, 1 сутки, 2 всё, 3 за 12 часов: старые методы; 4 мгновенный выкуп, 5 все лоты: текущий)
const WIN = [{ o: "securable", c: 4 }, { o: "available", c: 5 }], MINLOTS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const tier = (v, now) => (v.s && now < v.s ? "S" : v.a && now < v.a ? "A" : v.n === 0 || v.bad ? "C" : "B");
// цена по лотам (отсортированы по возрастанию, до 10): первый лот, у которого следующий не дороже его в 1,5 раза («пара рядом»); одиночные заниженные лоты отбрасываем; нет пары — второй по дешевизне
const pairPrice = (a) => { // a — цены по возрастанию. 7+ лотов: медиана 10 дешёвых, лоты дешевле её половины (демперы) отбрасываем, цена = самый дешёвый из оставшихся; меньше — «пара рядом»
  if (a.length >= 7) { const t = a.slice(0, 10), m = t.length % 2 ? t[(t.length - 1) / 2] : (t[t.length / 2 - 1] + t[t.length / 2]) / 2; const k = t.filter((x) => x >= m * 0.5); if (k.length) return k[0]; }
  for (let i = 0; i < a.length - 1; i++) if (a[i + 1] <= a[i] * 1.5) return a[i];
  return a.length > 1 ? a[1] : a[0];
};
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// лимиты GGG: короткое окно (до 10 с) — просто ждём, более длинное занято на 80% — останавливаемся
let wait = 0, raw = "";
function check(h) {
  let stop = false; raw = "";
  for (const k of ["ip", "account"]) {
    const lim = (h.get("x-rate-limit-" + k) || "").split(",");
    const stt = (h.get("x-rate-limit-" + k + "-state") || "").split(",");
    if (h.get("x-rate-limit-" + k)) raw += k + " " + lim.join(",") + " | " + stt.join(",") + "; ";
    for (let i = 0; i < lim.length; i++) {
      const [L, P] = lim[i].split(":").map(Number), U = Number((stt[i] || "").split(":")[0]);
      if (L > 0 && U / L >= 0.8) { if (P <= 10) wait = Math.max(wait, P * 1000 + 500); else stop = true; }
    }
  }
  return stop;
}
const pause = async () => { const w = wait; wait = 0; await sleep(PAUSE + w); };

async function main() {
  const r0 = await fetch(WORKER + "/api/bases-state", { headers: { "x-push-key": KEY } });
  if (!r0.ok) throw new Error("state HTTP " + r0.status);
  const { st, rates, names: listNames } = await r0.json();
  st.items = st.items || {};
  const now = Date.now();
  // паузу учитываем только свою: пауза воркера Cloudflare относится к другому IP
  if (st.until && now < st.until && st.dbg && st.dbg.src === "github") { console.log("пауза GGG ещё " + Math.ceil((st.until - now) / 60000) + " мин"); return; }
  const hdr = { "User-Agent": UA, Accept: "application/json" };
  const out = { items: {}, codes: {}, why: "", until: 0, league: st.league || "" };

  // лига
  const lr = await fetch("https://www.pathofexile.com/api/trade2/data/leagues", { headers: hdr });
  if (!lr.ok) { out.why = "лиги: HTTP " + lr.status; out.codes["лиги HTTP " + lr.status] = 1; return push(out); }
  const ls = ((await lr.json()).result || []).map((x) => x.id).filter((x) => !/^(HC|SSF|Standard|Hardcore)/i.test(x) && !/ssf/i.test(x));
  if (!ls.length) { out.why = "список лиг пуст"; return push(out); }
  if (st.league && st.league !== ls[0]) st.items = {}; // новая лига: старые цены не нужны
  st.league = out.league = ls[0];

  const names = listNames && listNames.length ? listNames : Object.keys(st.items);
  let searches = 0;
  const room = () => searches < MAX_SEARCH && Date.now() - t0 < MAX_MS;
  const search = async (base, filt, status) => {
    searches++;
    const q = { query: { status: { option: status || "available" }, type: base, stats: [{ type: "and", filters: [] }], filters: { type_filters: { filters: { rarity: { option: "normal" }, ilvl: filt } }, misc_filters: { filters: { corrupted: { option: "false" } } } } }, sort: { price: "asc" } };
    return fetch("https://www.pathofexile.com/api/trade2/search/" + encodeURIComponent(st.league), { method: "POST", headers: { ...hdr, "Content-Type": "application/json" }, body: JSON.stringify(q) });
  };
  const fetchLots = (sj, from = 0) => fetch("https://www.pathofexile.com/api/trade2/fetch/" + sj.result.slice(from, from + 10).join(",") + "?query=" + sj.id, { headers: hdr });
  const prices = async (fr, rec) => {
    const ps = [];
    let seen = 0;
    for (const x of (await fr.json()).result || []) {
      seen++;
      const ic = x && x.item && x.item.icon;
      if (rec && ic && !rec.i) rec.i = String(ic).replace(/^https:\/\/web\.poecdn\.com\/gen\/image\//, "");
      // помазанные (anoint) амулеты стоят по цене пассива, а не базы: такие лоты в цену не берём
      if (x && x.item && /Allocates /.test(JSON.stringify(x.item))) { out.codes["skip anoint"] = (out.codes["skip anoint"] || 0) + 1; continue; }
      const p = x && x.listing && x.listing.price, rt = p && (p.currency === "divine" ? 1 : rates[p.currency]);
      if (p && rt && p.amount > 0) ps.push(p.amount / rt);
    }
    ps.seen = seen;
    return ps.sort((x, y) => x - y);
  };
  const limited429 = (resp) => { const ra = Number(resp.headers.get("retry-after")) || 60; out.until = Date.now() + Math.min(ra, 7200) * 1000; check(resp.headers); out.why = "GGG 429, retry-after " + resp.headers.get("retry-after") + " | " + (resp.headers.get("x-rate-limit-policy") || "?") + " | " + raw; };
  const codeOf = (c) => { out.codes["HTTP " + c] = (out.codes["HTTP " + c] || 0) + 1; };
  let stopAll = false;

  // 1) дорогие базы: цена ilvl 81 и 80 (раз в сутки)
  const lowDue = [];
  for (const b of names) {
    const v = st.items[b];
    if (!v || v.bad || !(v.a > now) || !(v.mn >= 1)) continue;
    for (const lv of LOW) { const r = (now - ((v.l && v.l[lv] && v.l[lv].t) || 0)) / LOW_EVERY; if (r >= 0.9) lowDue.push({ b, lv, r }); }
  }
  lowDue.sort((x, y) => y.r - x.r);
  for (const { b, lv } of lowDue.slice(0, LOW_PER_RUN)) {
    if (!room() || stopAll) break;
    const rec = out.items[b] || { ...st.items[b] }, lo = { ...((rec.l || {})[lv] || {}) };
    const save = () => { out.items[b] = { ...rec, l: { ...(rec.l || {}), [lv]: lo } }; };
    const sr = await search(b, { min: lv, max: lv });
    if (sr.status === 429) { limited429(sr); stopAll = true; break; }
    lo.t = Date.now();
    if (!sr.ok) { codeOf(sr.status); save(); await pause(); continue; }
    const sj = await sr.json();
    lo.n = sj.total || 0;
    let stop = check(sr.headers), ok = !sj.total;
    if (sj.id && sj.total && !stop) {
      await pause();
      const fr = await fetchLots(sj);
      if (fr.status === 429) { limited429(fr); save(); stopAll = true; break; }
      if (fr.ok) { const ps = await prices(fr, null); if (ps.length) { lo.mn = Number(ps[0].toPrecision(4)); ok = true; } stop = stop || check(fr.headers); }
    }
    if (ok) { lo.u = Date.now(); if (!sj.total) lo.mn = null; }
    save();
    if (stop) { out.until = Date.now() + 5 * 60000; out.why = out.why || "лимит окна GGG (80%): " + raw; stopAll = true; break; }
    await pause();
  }

  // 2) основной список: самые просроченные
  const due = names.map((b) => {
    const v = st.items[b] || {};
    const r = (now - (v.t || 0)) / EVERY[tier(v, now)];
    const noIc = v.n > 0 && !v.i && !v.bad && now - (v.t || 0) > 30 * 60e3;
    return { b, r: r + (noIc ? 1 : 0), ok: r >= 0.9 || noIc };
  }).filter((x) => x.ok).sort((x, y) => y.r - x.r).slice(0, PER_RUN);
  let winOK = true; // если GGG не принял статус «Instant Buyout» (HTTP 400), до конца запуска ищем по всем лотам
  for (const { b: base } of stopAll ? [] : due) {
    if (!room()) break;
    const old = out.items[base] || st.items[base] || {};
    const soon = () => Date.now() - 0.8 * EVERY[tier(old, Date.now())];
    // лестница окон: 12 часов → всё; берём первое, где лотов не меньше MINLOTS
    let best = null, r429 = null, hard = null, stopW = false;
    for (let w = 0; w < WIN.length; w++) {
      if (w === 0 && !winOK) continue;
      if (best && (!room() || stopW)) break;
      const r = await search(base, { min: ILVL }, WIN[w].o);
      if (r.status === 429) { r429 = r; break; }
      if (r.status === 400 && w === 0) { codeOf(400); winOK = false; await pause(); continue; }
      if (!r.ok) { hard = r; break; }
      const j = await r.json();
      best = { sr: r, sj: j, w, c: WIN[w].c };
      stopW = check(r.headers);
      if ((j.total || 0) >= MINLOTS || w === WIN.length - 1) break;
      await pause();
    }
    if (r429) { limited429(r429); break; }
    if (hard && hard.status === 400) { out.items[base] = { ...old, t: Date.now(), bad: Date.now() }; await pause(); continue; }
    if (!best) { if (hard) codeOf(hard.status); out.items[base] = { ...old, t: soon() }; await pause(); continue; }
    // лестница оборвалась (лимит/время) на узком окне без лотов: это не «лотов нет», результат не принимаем
    if (best.w < WIN.length - 1 && !(best.sj.total > 0)) { out.items[base] = { ...old, t: soon() }; if (stopW) { out.until = Date.now() + 5 * 60000; out.why = out.why || "лимит окна GGG (80%): " + raw; break; } continue; }
    const sj = best.sj;
    const rec = { ...old, n: sj.total || 0, t: Date.now(), w: best.c };
    delete rec.bad;
    let stop = stopW, okData = !sj.total;
    if (sj.id && sj.total && !stop) {
      // берём лоты пачками по 10; если среди них мало простых (помазанные пропускаем), берём следующую пачку, всего до 30 лотов
      let all = [], seen = 0, page = 0, bad = false, r429b = false;
      for (; page < 3 && page * 10 < sj.result.length; page++) {
        await pause();
        const fr = await fetchLots(sj, page * 10);
        if (fr.status === 429) { limited429(fr); out.items[base] = { ...old, t: soon() }; r429b = true; break; }
        if (!fr.ok) { codeOf(fr.status); bad = true; break; }
        const pp = await prices(fr, rec);
        seen += pp.seen; all = all.concat(pp);
        stop = stop || check(fr.headers);
        if (all.length >= 7 || stop) break;
      }
      if (r429b) break;
      all.sort((x, y) => x - y);
      const ps = all.slice(0, 10), done = !(page < 3 && page * 10 < sj.result.length);
      // главная цена mn = «пара рядом» среди 10 самых дешёвых лотов (одиночные заниженные не берём), md = самый дешёвый лот
      if (ps.length) { rec.c = ps.length; rec.md = Number(ps[0].toPrecision(4)); rec.mn = Number(pairPrice(ps).toPrecision(4)); okData = true; }
      else if (!bad && done && seen > 0) { rec.n = 0; rec.mn = null; rec.md = null; rec.c = 0; okData = true; } // все проверенные лоты помазанные: простых лотов нет, цену не показываем
    }
    if (!okData && sj.total) rec.t = soon();
    if (okData) {
      rec.u = Date.now();
      if (rec.mn != null && sj.total) {
        // старая история была по минимальной цене: при переходе на медиану начинаем заново
        const dy = Math.floor(Date.now() / 86400e3), h = (old.w >= 4 ? (old.h || []) : []).filter((e) => e[0] > dy - 8);
        if (h.length && h[h.length - 1][0] === dy) h[h.length - 1][1] = rec.mn; else h.push([dy, rec.mn]);
        rec.h = h;
      }
      if (!sj.total) { rec.mn = null; rec.md = null; rec.c = 0; }
      if (rec.mn != null) {
        if (rec.mn >= 1) rec.a = Date.now() + HOT_MS;
        if (old.w >= 4 && old.mn > 0 && old.t > 0 && rec.mn >= old.mn * 3 && rec.mn >= 0.2) { rec.a = Date.now() + HOT_MS; rec.s = Date.now() + SPIKE_MS; }
      }
    } else if (!sj.total) rec.n = old.n;
    out.items[base] = rec;
    if (stop) { out.until = Date.now() + 5 * 60000; out.why = out.why || "лимит окна GGG (80%): " + raw; break; }
    await pause();
  }
  out.searches = searches;
  return push(out);
}

async function push(out) {
  out.why = out.why || "ok (GitHub), запросов поиска: " + (out.searches || 0);
  const r = await fetch(WORKER + "/api/bases-push", { method: "POST", headers: { "x-push-key": KEY, "content-type": "application/json" }, body: JSON.stringify(out) });
  console.log("итог:", out.why, "| обновлено баз:", Object.keys(out.items).length, "| ответ воркера:", r.status);
  if (!r.ok) throw new Error("push HTTP " + r.status);
}

main().catch((e) => { console.error("ошибка:", e && e.message || e); process.exit(1); });
