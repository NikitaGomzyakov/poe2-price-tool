// ==UserScript==
// @name         PoE2 Trade Helper (вставка предмета)
// @namespace    poe2-price-tool
// @version      0.1.0
// @description  Вставь текст предмета из игры (Ctrl+C или Ctrl+Alt+C), и скрипт сам найдёт похожие лоты на трейд-сайте PoE2.
// @match        https://www.pathofexile.com/trade2*
// @run-at       document-idle
// @grant        none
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
      const key = type + "|" + norm(e.text.replace(/\[[^\]|]*\|([^\]]*)\]/g, "$1").replace(/\[([^\]]*)\]/g, "$1"));
      if (!idx[key]) idx[key] = e.id;
    }
    return idx;
  }

  function matchMod(idx, mod) {
    const { t, values } = toTemplate(mod.text);
    const types = mod.type === "fractured" || mod.type === "desecrated" ? [mod.type, "explicit"] : [mod.type];
    const variants = [t, t.replace(/^#/, "+#"), t.replace(/reduced/i, "increased"), t.replace(/less/i, "more")];
    for (const ty of types) for (const v of variants) {
      const id = idx[ty + "|" + norm(v)];
      if (id) {
        let val = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
        if (/reduced|less/i.test(mod.text) && v !== t) val = val == null ? null : -val;
        return { id, val };
      }
    }
    return null;
  }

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
  #p2th.min .b{display:none}`;
  const style = document.createElement("style"); style.textContent = css; document.head.appendChild(style);

  const box = document.createElement("div");
  box.id = "p2th";
  box.innerHTML = `<header><span>Вставить предмет</span><span id="p2th-tg">–</span></header>
  <div class="b">
    <textarea id="p2th-txt" placeholder="В игре наведи на предмет, нажми Ctrl+Alt+C (или Ctrl+C) и вставь сюда"></textarea>
    <div>Лига <select id="p2th-lg"></select></div>
    <div>Мин. значения свойств: <input id="p2th-pct" type="number" min="50" max="100" value="90" style="width:60px">% от твоих</div>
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

  function renderMods() {
    $("p2th-mods").innerHTML = matched.map((m, i) => m.match
      ? `<label class="m"><input type="checkbox" data-i="${i}" checked> ${esc(m.text)}</label>`
      : `<div class="m no">✗ ${esc(m.text)} (не нашлось на трейде)</div>`).join("");
  }
  $("p2th-txt").addEventListener("input", () => {
    const txt = $("p2th-txt").value.trim();
    if (!txt) { matched = []; renderMods(); return; }
    item = parseItem(txt);
    matched = item.mods.map(m => ({ ...m, match: idx ? matchMod(idx, m) : null }));
    renderMods();
    setSt(`${item.name ? item.name + ", " : ""}${item.base}${item.ilvl ? ", ilvl " + item.ilvl : ""}. Совпало свойств: ${matched.filter(m => m.match).length} из ${matched.length}.`);
  });

  $("p2th-go").onclick = async () => {
    if (!item) { setSt("Сначала вставь текст предмета.", true); return; }
    const league = $("p2th-lg").value;
    const pct = Math.min(100, Math.max(10, +$("p2th-pct").value || 90)) / 100;
    const on = [...$("p2th-mods").querySelectorAll("input[type=checkbox]")].filter(c => c.checked).map(c => matched[+c.dataset.i]);
    const filters = on.map(m => {
      const f = { id: m.match.id, disabled: false };
      if (m.match.val != null) { const v = m.match.val * pct; f.value = { min: Number.isInteger(m.match.val) ? Math.floor(v) : Math.floor(v * 10) / 10 }; }
      return f;
    });
    const q = { query: { status: { option: "online" }, stats: [{ type: "and", filters }], filters: {} }, sort: { price: "asc" } };
    if (item.base) q.query.type = item.base;
    if (item.rarity === "unique" && item.name) q.query.name = item.name;
    q.query.filters.type_filters = { filters: { rarity: { option: item.rarity === "unique" ? "unique" : "nonunique" } } };
    if (item.ilvl && item.rarity !== "unique") q.query.filters.misc_filters = { filters: { ilvl: { min: Math.max(1, item.ilvl - 5) } } };
    if (item.rarity === "unique" || !on.length) q.query.stats = [{ type: "and", filters: [] }];

    $("p2th-go").disabled = true; setSt("Ищу..."); $("p2th-res").innerHTML = "";
    try {
      const r = await fetch(`/api/trade2/search/poe2/${encodeURIComponent(league)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(q) });
      if (r.status === 429) throw new Error("трейд-сайт просит подождать (лимит запросов), попробуй через минуту");
      if (!r.ok) throw new Error("поиск: ошибка " + r.status);
      const s = await r.json();
      const url = `/trade2/search/poe2/${encodeURIComponent(league)}/${s.id}`;
      let summary = `Найдено лотов: <b>${s.total}</b>.`;
      if (s.result && s.result.length) {
        const f = await fetch(`/api/trade2/fetch/${s.result.slice(0, 10).join(",")}?query=${s.id}`);
        if (f.ok) {
          const prices = (await f.json()).result.map(x => x && x.listing && x.listing.price).filter(Boolean);
          if (prices.length) {
            const byCur = {};
            for (const p of prices) (byCur[p.currency] = byCur[p.currency] || []).push(p.amount);
            const main = Object.entries(byCur).sort((a, b) => b[1].length - a[1].length)[0];
            const arr = main[1].sort((a, b) => a - b);
            summary += `<br>Самые дешёвые: от <b>${arr[0]} ${esc(main[0])}</b>, медиана первых ${arr.length}: <b>${arr[Math.floor(arr.length / 2)]} ${esc(main[0])}</b>.`;
          }
        }
      }
      $("p2th-res").innerHTML = summary + `<br><a href="${url}" style="color:#c9a45a">Открыть лоты на сайте</a>`;
      setSt(s.total ? "Готово. Если лотов слишком мало, сними галочки с редких свойств или уменьши %." : "Ничего не нашлось: сними часть галочек или уменьши %.");
    } catch (e) { setSt("Не получилось: " + e.message, true); }
    finally { $("p2th-go").disabled = false; }
  };
})();
