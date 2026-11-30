// ==UserScript==
// @name         PoE2 Trade Helper (вставка предмета)
// @namespace    poe2-price-tool
// @version      0.3.0
// @description  Вставь текст предмета из игры (Ctrl+C или Ctrl+Alt+C), и скрипт сам найдёт похожие лоты на трейд-сайте PoE2.
// @match        https://www.pathofexile.com/trade2*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      poe.ninja
// @updateURL    https://raw.githubusercontent.com/NikitaGomzyakov/poe2-price-tool/main/userscript/poe2-trade-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/NikitaGomzyakov/poe2-price-tool/main/userscript/poe2-trade-helper.user.js
// ==/UserScript==

(function () {
  "use strict";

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

  // ---------- trade API (same origin: runs with the player's own browser session and IP) ----------
  async function getStats() {
    try {
      const c = JSON.parse(localStorage.getItem("p2th:stats") || "null");
      if (c && Date.now() - c.at < 86400000) return c.data;
    } catch {}
    const r = await fetch("/api/trade2/data/stats");
    if (!r.ok) throw new Error("stats " + r.status);
    const data = (await r.json()).result;
    try { localStorage.setItem("p2th:stats", JSON.stringify({ at: Date.now(), data })); } catch {}
    return data;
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
    const ex = d.core.rates && d.core.rates.exalted;  // exalted per 1 divine
    if (!ex) return null;
    const data = {};
    for (const l of d.lines) if (l.id && l.primaryValue) data[l.id] = l.primaryValue * ex;
    data.divine = ex; data.exalted = 1;
    try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch {}
    return data;
  }
  const fmtEx = (v, rates) => rates && rates.divine && v >= rates.divine ? `${Math.round(v / rates.divine * 10) / 10} divine` : `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} exalted`;

  function leagueFromUrl() {
    const m = location.pathname.match(/\/trade2\/(?:search|exchange)\/poe2\/([^/]+)/);
    return m ? decodeURIComponent(m[1]) : "";
  }
  async function getLeagues() {
    try { const r = await fetch("/api/trade2/data/leagues"); return (await r.json()).result.filter(l => l.realm === "poe2" || !l.realm).map(l => l.id); }
    catch { return []; }
  }

  // ---------- panel ----------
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
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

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

  $("p2th-go").onclick = async () => {
    if (!item) { setSt("Сначала вставь текст предмета.", true); return; }
    const league = $("p2th-lg").value;
    const sim = $("p2th-mode").value === "sim";
    const pct = Math.min(100, Math.max(10, +$("p2th-pct").value || 80)) / 100;
    const on = [...$("p2th-mods").querySelectorAll("input[type=checkbox]")].filter(c => c.checked).map(c => matched[+c.dataset.i]);
    const filters = on.map(m => {
      const f = { id: m.match.id, disabled: false };
      if (m.match.val != null) { const v = m.match.val * pct; f.value = { min: Number.isInteger(m.match.val) ? Math.floor(v) : Math.floor(v * 10) / 10 }; }
      return f;
    });
    const n0 = Math.min(on.length, Math.max(1, +$("p2th-n").value || 1));
    const build = (n, ilvl) => {
      const group = sim && on.length > 1 && n < on.length ? { type: "count", value: { min: n }, filters } : { type: "and", filters };
      const q = { query: { status: { option: "online" }, stats: [group], filters: {} }, sort: { price: "asc" } };
      if (item.base) q.query.type = item.base;
      if (item.rarity === "unique" && item.name) q.query.name = item.name;
      q.query.filters.type_filters = { filters: { rarity: { option: item.rarity === "unique" ? "unique" : "nonunique" } } };
      if (ilvl && item.ilvl && item.rarity !== "unique") q.query.filters.misc_filters = { filters: { ilvl: { min: Math.max(1, item.ilvl - 5) } } };
      if (item.rarity === "unique" || !on.length) q.query.stats = [{ type: "and", filters: [] }];
      return q;
    };
    // in "similar" mode, loosen step by step if too few listings: drop item level, then one fewer matching mod
    const plan = [[n0, true, ""]];
    if (sim && item.rarity !== "unique") {
      if (item.ilvl) plan.push([n0, false, "без фильтра уровня предмета"]);
      if (n0 > 1 && on.length > 1) plan.push([n0 - 1, false, `совпадение ${n0 - 1} из ${on.length}`]);
    }

    $("p2th-go").disabled = true; setSt("Ищу..."); $("p2th-res").innerHTML = "";
    try {
      let s = null, relaxed = "";
      for (const [n, lv, note] of plan) {
        const r = await fetch(`/api/trade2/search/poe2/${encodeURIComponent(league)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(build(n, lv)) });
        if (r.status === 429) { if (s) break; throw new Error("трейд-сайт просит подождать (лимит запросов), попробуй через минуту"); }
        if (!r.ok) { if (s) break; throw new Error("поиск: ошибка " + r.status); }
        s = await r.json(); relaxed = note;
        if (s.total >= 3) break;
        setSt("Мало лотов, ослабляю фильтр...");
      }
      const url = `/trade2/search/poe2/${encodeURIComponent(league)}/${s.id}`;
      let summary = `Найдено лотов: <b>${s.total}</b>${relaxed ? ` (фильтр ослаблен: ${esc(relaxed)})` : ""}.`;
      const ids = (s.result || []).slice(0, sim ? 20 : 10);
      const rows = []; window.p2thDbg = null;
      for (let i = 0; i < ids.length; i += 10) {
        const f = await fetch(`/api/trade2/fetch/${ids.slice(i, i + 10).join(",")}?query=${s.id}`);
        if (f.status === 429) break;
        if (f.ok) for (const x of (await f.json()).result || []) if (x && x.listing && x.listing.price) { rows.push({ p: x.listing.price, ...similarity(on, x.item) }); if (!window.p2thDbg) window.p2thDbg = x.item; }
      }
      const rates = sim ? await getRates(league) : null;
      if (rates) for (const x of rows) x.ex = rates[x.p.currency] != null ? x.p.amount * rates[x.p.currency] : null;
      if (rows.length && sim && rates) {
        const best = rows.filter(x => x.ex != null).sort((a, b) => b.score - a.score || a.ex - b.ex);
        let top = best.filter(x => x.score >= 60).slice(0, 5);
        if (!top.length) top = best.slice(0, 3);
        if (top.length) summary += `<br>Оценка по ${top.length} самым похожим: <b>~${fmtEx(median(top.map(x => x.ex)), rates)}</b> (похожесть ${top.map(x => x.score + "%").join(", ")}).`;
        summary += `<table>` + best.slice(0, 8).map(x => `<tr><td>${x.score}%</td><td><b style="font-size:13px">${x.p.amount} ${esc(x.p.currency)}</b>${x.p.currency !== "exalted" ? `<br><span class="mi">≈ ${fmtEx(x.ex, rates)}</span>` : ""}</td><td class="mi">${x.missing.length ? "нет: " + x.missing.map(esc).join("; ") : "все свойства есть"}</td></tr>`).join("") + `</table>`;
      } else if (rows.length) {
        const byCur = {};
        for (const x of rows) (byCur[x.p.currency] = byCur[x.p.currency] || []).push(x);
        const [cur, list] = Object.entries(byCur).sort((a, b) => b[1].length - a[1].length)[0];
        if (!sim) {
          const arr = list.map(x => x.p.amount).sort((a, b) => a - b);
          summary += `<br>Самые дешёвые: от <b>${arr[0]} ${esc(cur)}</b>, медиана первых ${arr.length}: <b>${median(arr)} ${esc(cur)}</b>.`;
        } else {
          const best = [...rows].sort((a, b) => b.score - a.score || a.p.amount - b.p.amount);
          const same = best.filter(x => x.p.currency === cur);
          let top = same.filter(x => x.score >= 60).slice(0, 5);
          if (!top.length) top = same.slice(0, 3);
          summary += `<br>Оценка по ${top.length} самым похожим: <b>~${median(top.map(x => x.p.amount))} ${esc(cur)}</b> (похожесть ${top.map(x => x.score + "%").join(", ")}).`;
          summary += `<table>` + best.slice(0, 8).map(x => `<tr><td>${x.score}%</td><td><b style="font-size:13px">${x.p.amount} ${esc(x.p.currency)}</b></td><td class="mi">${x.missing.length ? "нет: " + x.missing.map(esc).join("; ") : "все свойства есть"}</td></tr>`).join("") + `</table>`;
        }
      }
      if (sim && rows.length && rows.every(x => x.score === 0) && window.p2thDbg) {
        const d = window.p2thDbg;
        summary += `<details style="margin-top:6px"><summary class="st">Похожесть 0%: покажи мне это (скрин)</summary><pre style="white-space:pre-wrap;font-size:11px">${esc(JSON.stringify({ e: d.explicitMods, i: d.implicitMods, h: d.extended && d.extended.hashes }, null, 1).slice(0, 1500))}</pre></details>`;
      }
      $("p2th-res").innerHTML = summary + `<br><a href="${url}" style="color:#c9a45a">Открыть лоты на сайте</a>`;
      setSt(s.total ? (sim ? "Готово. Похожесть 100% значит те же свойства с теми же значениями." : "Готово. Если лотов слишком мало, сними галочки с редких свойств или уменьши %.") : "Ничего не нашлось: уменьши число совпадающих свойств или %.");
    } catch (e) { setSt("Не получилось: " + e.message, true); }
    finally { $("p2th-go").disabled = false; }
  };
})();
