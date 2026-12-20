// ==UserScript==
// @name         PoE2 Trade Helper (вставка предмета)
// @namespace    poe2-price-tool
// @version      0.6.3
// @description  Вставь текст предмета из игры (Ctrl+C или Ctrl+Alt+C), и скрипт сам найдёт похожие лоты на трейд-сайте PoE2. Также даёт живую цену на странице оценщика.
// @match        https://www.pathofexile.com/trade2*
// @match        https://*/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      poe.ninja
// @connect      www.pathofexile.com
// @connect      pathofexile.com
// @updateURL    https://raw.githubusercontent.com/NikitaGomzyakov/poe2-price-tool/main/userscript/poe2-trade-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/NikitaGomzyakov/poe2-price-tool/main/userscript/poe2-trade-helper.user.js
// ==/UserScript==

(function () {
  "use strict";
  const ON_TRADE = location.hostname === "www.pathofexile.com" && location.pathname.startsWith("/trade2");
  // on any other site the script does nothing unless it is the PoE2 pricer page (it has <div id="p2live">)
  if (!ON_TRADE && !document.getElementById("p2live")) {
    let tries = 0;
    const t = setInterval(() => { if (document.getElementById("p2live")) { clearInterval(t); main(); } else if (++tries > 10) clearInterval(t); }, 500);
    return;
  }
  main();
  function main() {

  // ---------- parsing the in-game item text ----------
  const RANGE_RE = /(\d+(?:\.\d+)?)\(\s*-?\d+(?:\.\d+)?\s*-\s*-?\d+(?:\.\d+)?\s*\)/g; // "+60(55-69)" -> "+60"
  const STAT_LINE_RE = /^[^:]{2,40}:\s/;                                             // "Quality: +20%" etc.
  const SKIP_BLOCK_RE = /^(requires|grants skill|note|item level)/i;

  function parseItem(txt) {
    const blocks = txt.replace(/\r/g, "").split(/\n-{4,}\n/).map(b => b.split("\n").map(l => l.trim()).filter(Boolean));
    const it = { rarity: "rare", name: "", base: "", ilvl: 0, corrupted: false, mods: [] };
    const rest = [];
    for (const l of blocks[0] || []) {
      let m;
      if ((m = l.match(/^rarity\s*:\s*(.+)$/i))) it.rarity = /unique/i.test(m[1]) ? "unique" : /magic/i.test(m[1]) ? "magic" : /normal/i.test(m[1]) ? "normal" : "rare";
      else if (!/^item class\s*:/i.test(l)) rest.push(l);
    }
    if (rest.length >= 2) { it.name = rest[0]; it.base = rest[1]; } else it.base = rest[0] || "";
    // screenshot reading sometimes puts the base into the name line ("Amor Mandragora Changeling Talisman")
    if (it.name && it.base && it.name.toLowerCase().endsWith(" " + it.base.toLowerCase())) it.name = it.name.slice(0, -it.base.length).trim();
    for (const b of blocks.slice(1)) {
      const joined = b.join(" ");
      const lv = joined.match(/item level\s*:\s*(\d+)/i);
      if (lv) { it.ilvl = +lv[1]; continue; }
      if (b.length === 1 && /^corrupted$/i.test(b[0])) { it.corrupted = true; continue; }
      if (SKIP_BLOCK_RE.test(b[0]) || b.every(l => STAT_LINE_RE.test(l) && !/^\{/.test(l))) continue;
      let kind = "";
      for (let l of b) {
        if (/^\{.*\}$/.test(l)) { kind = /implicit/i.test(l) ? "implicit" : ""; continue; }
        if (/^\(.*\)$/.test(l)) continue;
        l = l.replace(RANGE_RE, "$1");
        let type = kind || "explicit";
        if (/\(implicit\)\s*$/i.test(l)) type = "implicit";
        else if (/\(rune\)\s*$/i.test(l)) type = "rune";
        else if (/\(enchant\)\s*$/i.test(l)) type = "enchant";
        else if (/\(fractured\)\s*$/i.test(l)) type = "fractured";
        else if (/\(desecrated\)\s*$/i.test(l)) type = "desecrated";
        l = l.replace(/\s*\((implicit|rune|enchant|fractured|desecrated|crafted|augmented)\)\s*$/i, "");
        if (STAT_LINE_RE.test(l) && !/^\+?\d/.test(l)) continue;
        it.mods.push({ text: l, type });
      }
    }
    return it;
  }

  // "+60 to maximum Life" -> template "+# to maximum Life", values [60]
  function toTemplate(text) {
    const values = [];
    const t = text.replace(/[+-]?\d+(?:\.\d+)?/g, m => { values.push(parseFloat(m)); return "#"; });
    return { t: t.replace(/^#/, "#"), values };
  }
  const norm = s => s.toLowerCase().replace(/\s+/g, " ").replace(/^\+/, "").trim();

  // ---------- trade API (runs with the player's own browser session and IP) ----------
  // on the trade site: normal fetch; on the pricer page: Tampermonkey request to the trade site (sends the player's cookies)
  function rawApi(path, opts = {}) {
    if (ON_TRADE) return fetch(path, opts).then(r => ({ ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text(), header: h => r.headers.get(h) }));
    return new Promise((res, rej) => GM_xmlhttpRequest({
      method: opts.method || "GET", url: "https://www.pathofexile.com" + path, headers: opts.headers, data: opts.body, timeout: 20000,
      onload: r => res({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.responseText), text: async () => r.responseText,
        header: h => { const m = String(r.responseHeaders || "").match(new RegExp("^" + h + ":\\s*(.*)$", "im")); return m ? m[1].trim() : null; } }),
      onerror: () => rej(new Error("нет связи с трейд-сайтом")), ontimeout: () => rej(new Error("трейд-сайт не ответил"))
    }));
  }
  // The trade site limits how often you can search (stricter at league start). Keep a gap between calls,
  // and on 429 wait as long as it asks (Retry-After) and try again once, showing a countdown.
  let lastCall = 0, waitHook = null;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function api(path, opts = {}) {
    for (let attempt = 0; ; attempt++) {
      const gap = (opts.method === "POST" ? 2500 : 1200) - (Date.now() - lastCall);
      if (gap > 0) await sleep(gap);
      lastCall = Date.now();
      const r = await rawApi(path, opts);
      if (r.status !== 429 || attempt >= 1) return r;
      let wait = parseInt(r.header && r.header("Retry-After"), 10);
      if (!(wait > 0)) wait = 60;
      wait = Math.min(wait, 120);
      for (let t = wait; t > 0; t--) { waitHook && waitHook(`Трейд просит подождать (лимит запросов). Повторю сам через ${t} с...`); await sleep(1000); }
      lastCall = Date.now();
    }
  }
  const searchCache = new Map();   // same search within 5 minutes: reuse, don't ask the trade site again
  async function getStats() {
    try {
      const c = JSON.parse(localStorage.getItem("p2th:stats:v2") || "null");
      if (c && Date.now() - c.at < 6 * 3600000) return c.data;   // 6 h: stat ids can change with a patch
    } catch {}
    const r = await api("/api/trade2/data/stats");
    if (!r.ok) throw new Error("stats " + r.status);
    const data = (await r.json()).result;
    try { localStorage.setItem("p2th:stats:v2", JSON.stringify({ at: Date.now(), data })); } catch {}
    return data;
  }

  // unique names and their bases as the trade site knows them (to split "Name Base" written as one line)
  async function getUniques() {
    try {
      const c = JSON.parse(localStorage.getItem("p2th:uniq:v1") || "null");
      if (c && Date.now() - c.at < 6 * 3600000) return c.data;
    } catch {}
    const r = await api("/api/trade2/data/items");
    if (!r.ok) return [];
    const data = [];
    for (const g of (await r.json()).result || []) for (const e of g.entries || []) if (e.name && e.flags && e.flags.unique) data.push([e.name, e.type]);
    try { localStorage.setItem("p2th:uniq:v1", JSON.stringify({ at: Date.now(), data })); } catch {}
    return data;
  }
  const lowName = s => (s || "").toLowerCase().replace(/[\u2018\u2019`]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
  async function fixUnique(item) {
    if (item.rarity !== "unique" || !item.name) return item;
    let list = []; try { list = await getUniques(); } catch {}
    if (!list.length) return item;
    const n = lowName(item.name), b = lowName(item.base);
    let hit = list.find(([nm, ty]) => lowName(nm) === n && (!b || lowName(ty) === b)) || list.find(([nm]) => lowName(nm) === n)
      || list.find(([nm, ty]) => lowName(nm + " " + ty) === n);
    if (!hit) {   // longest unique name the line starts with
      for (const e of list) { const k = lowName(e[0]); if ((n === k || n.startsWith(k + " ")) && (!hit || k.length > lowName(hit[0]).length)) hit = e; }
    }
    if (!hit) return { ...item, name: "", unknownName: item.name };   // name the trade site doesn't know: search by base only
    return { ...item, name: hit[0], base: hit[1] || item.base, knownUnique: true };
  }

  function buildIndex(stats) {
    const idx = {};
    for (const g of stats) for (const e of g.entries || []) {
      const type = (e.type || g.id || "").toLowerCase();
      let txt = norm(e.text.replace(/\[[^\]|]*\|([^\]]*)\]/g, "$1").replace(/\[([^\]]*)\]/g, "$1"));
      // "... (Local)" = the mod on armour/weapons that changes the item itself
      const local = /\s*\(local\)$/.test(txt);
      if (local) txt = txt.replace(/\s*\(local\)$/, "");
      const key = type + (local ? "|local|" : "|") + txt;
      if (!idx[key]) idx[key] = e.id;
    }
    return idx;
  }

  // armour and weapons use the "(Local)" version of defence/damage mods
  const isAccessory = base => /\b(ring|amulet|belt|jewel|charm|flask|talisman|ruby|emerald|sapphire|diamond|time-lost)\b/i.test(base || "");
  function matchMod(idx, mod, preferLocal) {
    const { t, values } = toTemplate(mod.text);
    const types = mod.type === "fractured" || mod.type === "desecrated" ? [mod.type, "explicit"] : [mod.type];
    const variants = [t, t.replace(/^#/, "+#"), t.replace(/reduced/i, "increased"), t.replace(/less/i, "more")];
    for (const ty of types) for (const v of variants) {
      const id = (preferLocal && idx[ty + "|local|" + norm(v)]) || idx[ty + "|" + norm(v)] || idx[ty + "|local|" + norm(v)];
      if (id) {
        let val = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
        if (/reduced|less/i.test(mod.text) && v !== t) val = val == null ? null : -val;
        return { id, val };
      }
    }
    return null;
  }

  // currency values in exalted, from poe.ninja (cached 1 hour), so prices in chaos/divine/exalted can be compared
  async function getRates(league) {
    const key = "p2th:rates:" + league;
    try { const c = JSON.parse(localStorage.getItem(key) || "null"); if (c && Date.now() - c.at < 3600000) return c.data; } catch {}
    if (typeof GM_xmlhttpRequest !== "function") return null;
    const d = await new Promise(res => GM_xmlhttpRequest({
      method: "GET", timeout: 15000,
      url: "https://poe.ninja/poe2/api/economy/exchange/current/overview?type=Currency&league=" + encodeURIComponent(league),
      onload: r => { try { res(JSON.parse(r.responseText)); } catch { res(null); } }, onerror: () => res(null), ontimeout: () => res(null)
    }));
    if (!d || !d.lines || !d.core) return null;
    const ex = d.core.rates && d.core.rates.exalted;  // exalted per 1 unit of poe.ninja's primary currency (divine before 1.0, chaos since)
    if (!ex) return null;
    const data = {};
    for (const l of d.lines) if (l.id && l.primaryValue) data[l.id] = l.primaryValue * ex;
    if (!data.divine) data.divine = d.core.primary === "divine" || !d.core.primary ? ex : (d.core.rates.divine ? ex / d.core.rates.divine : null);
    if (d.core.primary && !data[d.core.primary]) data[d.core.primary] = ex;
    data.exalted = 1;
    try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch {}
    return data;
  }
  const fmtEx = (v, rates) => rates && rates.divine && v >= rates.divine ? `${Math.round(v / rates.divine * 10) / 10} divine` : `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} exalted`;

  function leagueFromUrl() {
    const m = location.pathname.match(/\/trade2\/(?:search|exchange)\/poe2\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }
  async function getLeagues() {
    try { const r = await api("/api/trade2/data/leagues"); return (await r.json()).result.filter(l => l.realm === "poe2" || !l.realm).map(l => l.id); }
    catch { return []; }
  }

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // listing mod text from the trade API: "[Life|Maximum Life]" markup -> plain text
  const plain = t => String(t).replace(/\[[^\]|]*\|([^\]]*)\]/g, "$1").replace(/\[([^\]]*)\]/g, "$1");
  const tplKey = t => norm(toTemplate(t).t.replace(/^\+?#/, "#"));
  // how close a listed item is to ours, 0..100: average over our checked mods (missing mod = 0)
  const KINDS = ["implicit", "explicit", "fractured", "desecrated", "rune", "enchant", "crafted"];
  function similarity(on, it) {
    it = it || {};
    const theirs = {}, byId = {};
    for (const k of KINDS) {
      const texts = it[k + "Mods"] || [];
      for (const t of texts) { const p = toTemplate(plain(typeof t === "string" ? t : (t && t.description) || "")); theirs[norm(p.t.replace(/^\+?#/, "#"))] = p.values; }
      // stat ids of the listed item's mods (more reliable than comparing text)
      for (const h of (it.extended && it.extended.hashes && it.extended.hashes[k]) || []) {
        const id = Array.isArray(h) ? h[0] : h;
        const ix = Array.isArray(h) && Array.isArray(h[1]) && h[1].length ? h[1][0] : -1;
        const t = ix >= 0 ? texts[ix] : null;
        const id2 = String(id).replace(/^[a-z]+\./, "");
        byId[id2] = t ? toTemplate(plain(typeof t === "string" ? t : t.description || "")).values : (byId[id2] || []);
      }
    }
    const missing = [];
    let sum = 0;
    for (const m of on) {
      const ours = toTemplate(m.text);
      let tv = theirs[tplKey(m.text)];
      if (!tv && m.match) { const v = byId[String(m.match.id).replace(/^[a-z]+\./, "")]; if (v) tv = v.length ? v : ours.values; }
      if (!tv) { missing.push(m.text); continue; }
      if (!ours.values.length) { sum += 1; continue; }
      const a = ours.values.reduce((x, y) => x + y, 0) / ours.values.length;
      const b = tv.length ? tv.reduce((x, y) => x + y, 0) / tv.length : 0;
      const mx = Math.max(Math.abs(a), Math.abs(b)) || 1;
      sum += Math.max(0, 1 - Math.abs(a - b) / mx);
    }
    return { score: on.length ? Math.round(sum / on.length * 100) : 100, missing };
  }
  const median = arr => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };


  // ---------- search shared by the trade panel and the pricer page ----------
  // on = mods to use (each {text, match:{id,val}}); returns listings ranked by similarity, prices converted to exalted
  async function runSearch({ item, on, league, sim, pct, n0, onStatus }) {
    waitHook = onStatus;
    const ck = JSON.stringify([league, sim, pct, n0, item.base, item.name, item.rarity, item.ilvl, on.map(m => [m.match.id, m.min, m.match.val])]);
    const hit = searchCache.get(ck);
    if (hit && Date.now() - hit.at < 300000) return hit.res;
    item = await fixUnique(item);
    let safeMode = false;   // after a 400: no tier minimums, no base type (the trade site rejected something in them)
    const mkFilters = () => on.map(m => {
      const f = { id: m.match.id, disabled: false };
      if (m.min != null && isFinite(m.min) && !safeMode) f.value = { min: m.min };   // lower bound of the mod's tier (sent by the pricer page)
      else if (m.match.val != null) { const v = m.match.val * pct; f.value = { min: Number.isInteger(m.match.val) ? Math.floor(v) : Math.floor(v * 10) / 10 }; }
      return f;
    });
    const bad = new Set();   // stat ids the trade site rejected
    // query "shape" the trade site accepts; patch 1.0 may have renamed status/rarity options, so we try variants and remember what worked
    const VARIANTS = [{ st: "online", rar: true }, { st: "available", rar: true }, { st: "securable", rar: true }, { st: "online", rar: false }, { st: "available", rar: false }, { st: "any", rar: false }, { st: null, rar: false }];
    let vi = 0; try { vi = Math.min(VARIANTS.length - 1, Math.max(0, +localStorage.getItem("p2th:qv") || 0)); } catch {}
    const build = (n, ilvl, only) => {
      let filters = mkFilters().filter(f => !bad.has(f.id));
      if (only) filters = filters.filter(f => f.id === only);
      n = Math.min(n, filters.length);
      const group = sim && on.length > 1 && n < on.length ? { type: "count", value: { min: n }, filters } : { type: "and", filters };
      const V = VARIANTS[vi];
      const q = { query: { stats: [group], filters: {} }, sort: { price: "asc" } };
      if (V.st) q.query.status = { option: V.st };
      if (item.base && (!safeMode || item.knownUnique)) q.query.type = item.base;
      if (item.rarity === "unique" && item.name) q.query.name = item.name;
      if (V.rar) q.query.filters.type_filters = { filters: { rarity: { option: item.rarity === "unique" ? "unique" : "nonunique" } } };
      if (ilvl && item.ilvl && item.rarity !== "unique") q.query.filters.misc_filters = { filters: { ilvl: { min: Math.max(1, item.ilvl - 5) } } };
      if (item.rarity === "unique" || !filters.length) q.query.stats = [{ type: "and", filters: [] }];
      return q;
    };
    // in "similar" mode, loosen step by step if too few listings: drop item level, then one fewer matching mod
    const plan = [[n0, true, ""]];
    if (sim && item.rarity !== "unique") {
      if (n0 > 1 && on.length > 1) plan.push([n0 - 1, false, `совпадение ${n0 - 1} из ${on.length}, без фильтра уровня`]);
      else if (item.ilvl) plan.push([n0, false, "без фильтра уровня предмета"]);
    }
    let s = null, relaxed = "";
    for (const [n, lv, note] of plan) {
      const r = await api(`/api/trade2/search/poe2/${encodeURIComponent(league)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(build(n, lv)) });
      if (r.status === 429) { if (s) break; throw new Error("трейд-сайт всё ещё просит подождать (лимит запросов). Подожди пару минут и нажми снова"); }
      if (r.status === 401 || r.status === 403) { if (s) break; throw new Error("трейд-сайт не пускает (" + r.status + "): зайди на pathofexile.com в этом браузере и войди в аккаунт"); }
      if (r.status === 400 && !safeMode) {
        let msg = ""; try { const j = await r.json(); msg = (j.error && j.error.message) || ""; } catch {}
        console.warn("[p2th] search 400:", msg, JSON.stringify(build(n, lv)));
        safeMode = true; onStatus && onStatus("Трейд не принял запрос" + (msg ? ` (${msg})` : "") + ", пробую проще...");
        try { localStorage.removeItem("p2th:stats:v2"); } catch {}   // stat list may be outdated: reload it next time
        const post = q => api(`/api/trade2/search/poe2/${encodeURIComponent(league)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(q) });
        let r2 = await post(build(n, lv));
        if (r2.status === 400) {
          // find which part the trade site rejects: first the query without any mods, then each mod on its own
          onStatus && onStatus("Ищу, какое свойство не нравится трейду...");
          const ids = [...new Set(mkFilters().map(f => f.id))];
          const base = build(n, false); base.query.stats = [{ type: "and", filters: [] }];
          let rb = await post(base);
          while (rb.status === 400 && vi < VARIANTS.length - 1) {
            vi++; onStatus && onStatus(`Подбираю формат запроса для трейда (вариант ${vi + 1} из ${VARIANTS.length})...`);
            const b2 = build(n, false); b2.query.stats = [{ type: "and", filters: [] }];
            rb = await post(b2);
            if (rb.ok) { try { localStorage.setItem("p2th:qv", String(vi)); } catch {} }
          }
          if (rb.status === 400) {
            let m3 = ""; try { const j = await rb.json(); m3 = (j.error && j.error.message) || ""; } catch {}
            throw new Error(`трейд не принимает даже запрос без свойств (${m3 || msg}). Скинь Claude этот текст: ${JSON.stringify(base).slice(0, 400)}`);
          }
          for (const id of ids.slice(0, 8)) {
            const one = await post(build(1, false, id));
            if (one.status === 400) bad.add(id);
            else if (one.status === 429) break;
          }
          if (bad.size === ids.length) throw new Error("трейд не принял ни одно свойство этой вещи (" + msg + "). Скинь Claude текст вещи");
          r2 = await post(build(n, lv));
        }
        const badText = on.filter(m => bad.has(m.match.id)).map(m => m.text);
        if (r2.ok) { s = await r2.json(); relaxed = [note, "без тиров и базы", badText.length ? "без свойств, которые трейд не принял: " + badText.join("; ") : ""].filter(Boolean).join(", "); if (s.total >= 3) break; continue; }
        let m2 = ""; try { const j = await r2.json(); m2 = (j.error && j.error.message) || ""; } catch {}
        throw new Error("поиск: ошибка " + r2.status + (m2 || msg ? ` (${m2 || msg})` : ""));
      }
      if (!r.ok) { if (s) break; let msg = ""; try { const j = await r.json(); msg = (j.error && j.error.message) || ""; } catch {} throw new Error("поиск: ошибка " + r.status + (msg ? ` (${msg})` : "")); }
      s = await r.json(); relaxed = note;
      if (s.total >= 3) break;
      onStatus && onStatus("Мало лотов, ослабляю фильтр...");
    }
    const ids = (s.result || []).slice(0, sim ? 20 : 10);
    const rows = []; let dbg = null;
    for (let i = 0; i < ids.length; i += 10) {
      const f = await api(`/api/trade2/fetch/${ids.slice(i, i + 10).join(",")}?query=${s.id}`);
      if (f.status === 429) break;
      if (f.ok) for (const x of (await f.json()).result || []) if (x && x.listing && x.listing.price) { rows.push({ p: x.listing.price, ...similarity(on, x.item) }); if (!dbg) dbg = x.item; }
    }
    const rates = await getRates(league);
    if (rates) for (const x of rows) x.ex = rates[x.p.currency] != null ? x.p.amount * rates[x.p.currency] : null;
    const res = { total: s.total, relaxed, url: `https://www.pathofexile.com/trade2/search/poe2/${encodeURIComponent(league)}/${s.id}`, rows: [], estimate: "", sims: [], cheapest: "", dbg: null };
    const fmtP = x => x.ex != null && rates ? fmtEx(x.ex, rates) : `${x.p.amount} ${x.p.currency}`;
    if (rows.length && sim) {
      const usable = rates ? rows.filter(x => x.ex != null) : rows;
      const best = [...usable].sort((a, b) => b.score - a.score || (rates ? a.ex - b.ex : a.p.amount - b.p.amount));
      let pool = best;
      if (!rates) { const cur = Object.entries(best.reduce((m, x) => (m[x.p.currency] = (m[x.p.currency] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1])[0][0]; pool = best.filter(x => x.p.currency === cur); }
      let top = pool.filter(x => x.score >= 60).slice(0, 5);
      if (!top.length) top = pool.slice(0, 3);
      if (top.length) { const mid = [...top].sort((a, b) => (a.ex ?? a.p.amount) - (b.ex ?? b.p.amount))[Math.floor(top.length / 2)]; res.estimate = fmtP(mid); res.sims = top.map(x => x.score); }
      res.rows = best.slice(0, 8).map(x => ({ score: x.score, price: `${x.p.amount} ${x.p.currency}`, approx: x.p.currency !== "exalted" && x.ex != null && rates ? fmtEx(x.ex, rates) : "", missing: x.missing }));
      if (rows.every(x => x.score === 0) && dbg) res.dbg = JSON.stringify({ e: dbg.explicitMods, i: dbg.implicitMods, h: dbg.extended && dbg.extended.hashes }, null, 1).slice(0, 1500);
    } else if (rows.length) {
      const sorted = [...rows].sort((a, b) => (a.ex ?? a.p.amount) - (b.ex ?? b.p.amount));
      res.cheapest = `от <b>${esc(fmtP(sorted[0]))}</b>, медиана первых ${sorted.length}: <b>${esc(fmtP(sorted[Math.floor(sorted.length / 2)]))}</b>`;
    }
    searchCache.set(ck, { at: Date.now(), res });
    return res;
  }

  function resultHtml(res) {
    let h = `Найдено лотов: <b>${res.total}</b>${res.relaxed ? ` (фильтр ослаблен: ${esc(res.relaxed)})` : ""}.`;
    if (res.estimate) h += `<br>Оценка по ${res.sims.length} самым похожим: <b>~${esc(res.estimate)}</b> (похожесть ${res.sims.map(x => x + "%").join(", ")}).`;
    if (res.cheapest) h += `<br>Самые дешёвые: ${res.cheapest}.`;
    if (res.rows.length) h += `<table>` + res.rows.map(x => `<tr><td>${x.score}%</td><td><b style="font-size:13px">${esc(x.price)}</b>${x.approx ? `<br><span class="mi">≈ ${esc(x.approx)}</span>` : ""}</td><td class="mi">${x.missing.length ? "нет: " + x.missing.map(esc).join("; ") : "все свойства есть"}</td></tr>`).join("") + `</table>`;
    if (res.dbg) h += `<details style="margin-top:6px"><summary class="st">Похожесть 0%: покажи мне это (скрин)</summary><pre style="white-space:pre-wrap;font-size:11px">${esc(res.dbg)}</pre></details>`;
    return h;
  }
  // ---------- panel on the trade site ----------
  function tradePanel() {
    const css = `
    #p2th{position:fixed;right:16px;bottom:16px;z-index:99999;width:340px;max-height:80vh;overflow:auto;background:#17130f;color:#e9dfc9;border:1px solid #7d6232;border-radius:6px;font:14px/1.4 sans-serif;box-shadow:0 4px 20px #000a}
    #p2th header{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:#231b11;color:#c9a45a;font-weight:700;cursor:pointer}
    #p2th .b{padding:10px;display:grid;gap:8px}
    #p2th textarea{width:100%;min-height:110px;background:#0f0c09;color:#e9dfc9;border:1px solid #3a2f22;border-radius:4px;font:12px monospace;padding:6px;box-sizing:border-box}
    #p2th select,#p2th input[type=number]{background:#0f0c09;color:#e9dfc9;border:1px solid #3a2f22;border-radius:4px;padding:4px}
    #p2th button{background:linear-gradient(#b38d45,#7d6232);color:#140f08;border:1px solid #d8b56b;border-radius:4px;padding:7px 12px;font-weight:700;cursor:pointer}
    #p2th label.m{display:flex;gap:6px;align-items:flex-start;font-size:13px}
    #p2th .m.no{color:#a3977f}
    #p2th .st{color:#a3977f;font-size:13px}
    #p2th .err{color:#e0634f}
    #p2th .res b{color:#c9a45a;font-size:18px}
    #p2th.min .b{display:none}
    #p2th table{width:100%;border-collapse:collapse;font-size:12px;margin-top:6px}
    #p2th td{padding:3px 4px;border-top:1px solid #3a2f22;vertical-align:top}
    #p2th td.mi{color:#a3977f}`;
    const style = document.createElement("style"); style.textContent = css; document.head.appendChild(style);

    const box = document.createElement("div");
    box.id = "p2th";
    box.innerHTML = `<header><span>Вставить предмет</span><span id="p2th-tg">–</span></header>
    <div class="b">
      <textarea id="p2th-txt" placeholder="В игре наведи на предмет, нажми Ctrl+Alt+C (или Ctrl+C) и вставь сюда"></textarea>
      <div>Лига <select id="p2th-lg"></select></div>
      <div>Режим <select id="p2th-mode"><option value="sim">Похожие (не 1 в 1)</option><option value="all">Точно (все отмеченные)</option></select></div>
      <div id="p2th-nrow">Должно совпасть свойств: <input id="p2th-n" type="number" min="1" value="1" style="width:50px"> из <span id="p2th-m">0</span></div>
      <div>Мин. значения свойств: <input id="p2th-pct" type="number" min="50" max="100" value="80" style="width:60px">% от твоих</div>
      <div id="p2th-mods"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button id="p2th-go">Найти похожие</button></div>
      <div id="p2th-st" class="st"></div>
      <div id="p2th-res" class="res"></div>
    </div>`;
    document.body.appendChild(box);
    const $ = id => document.getElementById(id);
    $("p2th-tg").parentElement.onclick = () => { box.classList.toggle("min"); $("p2th-tg").textContent = box.classList.contains("min") ? "+" : "–"; };
    const setSt = (msg, err) => { $("p2th-st").textContent = msg; $("p2th-st").className = err ? "st err" : "st"; };

    let idx = null, item = null, matched = [];
    (async () => {
      const urlLeague = leagueFromUrl();
      const leagues = await getLeagues();
      const list = [...new Set([urlLeague, ...leagues].filter(Boolean))];
      $("p2th-lg").innerHTML = list.map(l => `<option>${esc(l)}</option>`).join("");
      try { idx = buildIndex(await getStats()); } catch (e) { setSt("Не удалось загрузить список свойств с трейд-сайта: " + e.message, true); }
    })();

    function syncN() {
      const m = $("p2th-mods").querySelectorAll("input[type=checkbox]:checked").length;
      $("p2th-m").textContent = m;
      $("p2th-n").max = Math.max(1, m);
      $("p2th-n").value = Math.max(1, m <= 2 ? m : m - 1);
    }
    $("p2th-mode").onchange = () => { $("p2th-nrow").hidden = $("p2th-mode").value !== "sim"; };
    function renderMods() {
      setTimeout(syncN);
      $("p2th-mods").innerHTML = matched.map((m, i) => m.match
        ? `<label class="m"><input type="checkbox" data-i="${i}" checked> ${esc(m.text)}</label>`
        : `<div class="m no">✗ ${esc(m.text)} (не нашлось на трейде)</div>`).join("");
    }
    $("p2th-mods").addEventListener("change", syncN);
    $("p2th-n").addEventListener("change", () => { const m = +$("p2th-m").textContent || 1; $("p2th-n").value = Math.min(m, Math.max(1, +$("p2th-n").value || 1)); });
    $("p2th-txt").addEventListener("input", () => {
      const txt = $("p2th-txt").value.trim();
      if (!txt) { matched = []; renderMods(); return; }
      item = parseItem(txt);
      matched = item.mods.map(m => ({ ...m, match: idx ? matchMod(idx, m, !isAccessory(item.base)) : null }));
      renderMods();
      setSt(`${item.name ? item.name + ", " : ""}${item.base}${item.ilvl ? ", ilvl " + item.ilvl : ""}. Совпало свойств: ${matched.filter(m => m.match).length} из ${matched.length}.`);
    });


    $("p2th-go").onclick = async () => {
      if (!item) { setSt("Сначала вставь текст предмета.", true); return; }
      const sim = $("p2th-mode").value === "sim";
      const on = [...$("p2th-mods").querySelectorAll("input[type=checkbox]")].filter(c => c.checked).map(c => matched[+c.dataset.i]);
      $("p2th-go").disabled = true; setSt("Ищу..."); $("p2th-res").innerHTML = "";
      try {
        const res = await runSearch({ item, on, league: $("p2th-lg").value, sim, pct: Math.min(100, Math.max(10, +$("p2th-pct").value || 80)) / 100,
          n0: Math.min(on.length, Math.max(1, +$("p2th-n").value || 1)), onStatus: setSt });
        $("p2th-res").innerHTML = resultHtml(res) + `<br><a href="${res.url}" style="color:#c9a45a">Открыть лоты на сайте</a>`;
        setSt(res.total ? (sim ? "Готово. Похожесть 100% значит те же свойства с теми же значениями." : "Готово. Если лотов слишком мало, сними галочки с редких свойств или уменьши %.") : "Ничего не нашлось: уменьши число совпадающих свойств или %.");
      } catch (e) { setSt("Не получилось: " + e.message, true); }
      finally { $("p2th-go").disabled = false; }
    };
  }

  // ---------- pricer page bridge ----------
  // the page posts {p2live:"req", id, text, league}; we answer {p2live:"res", id, ...} with live trade prices
  function pricerBridge() {
    const VERSION = (typeof GM_info !== "undefined" && GM_info.script && GM_info.script.version) || "";
    const hello = () => window.postMessage({ p2live: "hello", version: VERSION }, "*");
    hello();
    let idx = null;
    window.addEventListener("message", async e => {
      const d = e.data;
      if (!d || typeof d !== "object") return;  // (no e.source check: in Tampermonkey "window" is a wrapper)
      if (d.p2live === "ping") { hello(); return; }
      if (d.p2live !== "req") return;
      const reply = o => window.postMessage({ p2live: "res", id: d.id, ...o }, "*");
      try {
        if (!idx) { reply({ status: "Загружаю список свойств с трейд-сайта..." }); idx = buildIndex(await getStats()); }
        const item = parseItem(String(d.text || ""));
        const all = item.mods.map(m => ({ ...m, match: matchMod(idx, m, !isAccessory(item.base)) }));
        const on = all.filter(m => m.match);
        if (d.mins) for (const m of on) if (d.mins[m.text] != null) m.min = d.mins[m.text];
        const n0 = on.length <= 2 ? Math.max(1, on.length) : on.length - 1;
        reply({ status: "Ищу на трейде..." });
        const res = await runSearch({ item, on, league: d.league || "Standard", sim: true, pct: 0.8, n0, onStatus: t => reply({ status: t }) });
        reply({ done: true, ...res, dbg: res.dbg, unmatched: all.filter(m => !m.match).map(m => m.text), used: item.rarity === "unique" ? "" : `${n0} из ${on.length}` });
      } catch (err) { reply({ done: true, error: String(err && err.message || err) }); }
    });
  }

  if (ON_TRADE) tradePanel(); else pricerBridge();
  }
})();
