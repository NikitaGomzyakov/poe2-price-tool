"""Collect PoE2 item modifier tiers from poe2db.tw into mods.json (for the pricer page).
Usage: python3 build_mods.py [out.json]   (downloads ~30 MB, takes ~2 min)"""
import json, re, sys, time, html, urllib.request
CLASSES = ["Claws","Daggers","Wands","One_Hand_Swords","One_Hand_Axes","One_Hand_Maces","Sceptres","Spears","Flails","Bows","Staves",
 "Two_Hand_Swords","Two_Hand_Axes","Two_Hand_Maces","Quarterstaves","Crossbows","Traps","Talismans","Amulets","Rings","Belts",
 "Gloves_str","Gloves_dex","Gloves_int","Gloves_str_dex","Gloves_str_int","Gloves_dex_int",
 "Boots_str","Boots_dex","Boots_int","Boots_str_dex","Boots_str_int","Boots_dex_int",
 "Body_Armours_str","Body_Armours_dex","Body_Armours_int","Body_Armours_str_dex","Body_Armours_str_int","Body_Armours_dex_int","Body_Armours_str_dex_int",
 "Helmets_str","Helmets_dex","Helmets_int","Helmets_str_dex","Helmets_str_int","Helmets_dex_int",
 "Quivers","Shields_str","Shields_str_dex","Shields_str_int","Bucklers","Foci","Ruby","Emerald","Sapphire","Diamond","Life_Flasks","Mana_Flasks","Charms"]
GROUPS = {"normal": "", "desecrated": "d"}
NUM = r"-?\d+(?:\.\d+)?"
RANGE = re.compile(r"\((" + NUM + r")\s*[—–-]\s*(" + NUM + r")\)|(" + NUM + r")")

def get(cls, cache=None):
    if cache:
        try: return open(f"{cache}/{cls}.html", encoding="utf-8").read()
        except OSError: pass
    req = urllib.request.Request("https://poe2db.tw/us/" + cls, headers={"User-Agent": "Mozilla/5.0 (poe2-price-tool data build)"})
    return urllib.request.urlopen(req, timeout=60).read().decode("utf-8")

def lines_of(s):
    s = re.sub(r"<br\s*/?>", "\n", s)
    s = html.unescape(re.sub(r"<[^>]+>", "", s))
    out = []
    for l in s.split("\n"):
        l = l.strip()
        if not l: continue
        rng = []
        def sub(m):
            f = lambda x: int(float(x)) if float(x).is_integer() else float(x)
            if m.group(1) is not None: rng.append([f(m.group(1)), f(m.group(2))])
            else: rng.append([f(m.group(3))] * 2)
            return "#"
        out.append([RANGE.sub(sub, l), rng])
    return out

def parse(page):
    i = page.index("new ModsView(") + len("new ModsView(")
    o, _ = json.JSONDecoder().raw_decode(page[i:])
    bases = sorted(set(re.findall(r'class="whiteitem [^"]*"[^>]*>([^<]+)</a>', page)))
    mods = []
    for g, tag in GROUPS.items():
        for m in o.get(g) or []:
            gen = {"1": "P", "2": "S"}.get(str(m.get("ModGenerationTypeID")), "")
            if g == "normal" and not gen: continue
            ls = lines_of(m.get("str", ""))
            if not ls: continue
            mods.append({"g": gen, "f": ",".join(m.get("ModFamilyList") or []), "n": m.get("Name", ""), "l": int(m.get("Level") or 0),
                         "w": int(m.get("DropChance") or 0), "t": [x[0] for x in ls], "r": [x[1] for x in ls], "k": tag})
    # tiers: within the same family + text, highest level = T1
    groups = {}
    for m in mods: groups.setdefault((m["k"], m["g"], m["f"], "\n".join(m["t"])), []).append(m)
    for lst in groups.values():
        lst.sort(key=lambda m: -m["l"])
        for i, m in enumerate(lst): m["T"] = i + 1; m["N"] = len(lst)
    return bases, mods

def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else "mods.json"
    cache = sys.argv[2] if len(sys.argv) > 2 else None
    out = {"updated": time.strftime("%Y-%m-%d"), "classes": {}, "bases": {}}
    for c in CLASSES:
        try: page = get(c, cache)
        except Exception as e: print("skip", c, e); continue
        bases, mods = parse(page)
        # compact rows: [gen, tier, tiers, level, weight, name, lines, ranges, group, family]
        out["classes"][c] = [[m["g"], m["T"], m["N"], m["l"], m["w"], m["n"], m["t"], m["r"], m["k"], m["f"]] for m in mods]
        for b in bases: out["bases"].setdefault(b, c)
        if not cache: time.sleep(1)
    json.dump(out, open(out_path, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print("classes", len(out["classes"]), "bases", len(out["bases"]))

if __name__ == "__main__": main()
