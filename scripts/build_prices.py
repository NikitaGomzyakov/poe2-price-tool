import json, urllib.request, urllib.parse, base64, io, sys, time, os
from PIL import Image
UA={"User-Agent":"poe2-price-helper/0.1"}
TYPES=[("Currency","Валюта"),("Ritual","Знамения"),("Essences","Эссенции"),("Delirium","Делириум"),("Breach","Разлом"),("Abyss","Бездна"),("Expedition","Экспедиция"),("Runes","Руны"),("SoulCores","Ядра душ"),("Idols","Идолы"),("Fragments","Фрагменты"),("Verisium","Веризий"),("UncutGems","Неогранённые камни"),("LineageSupportGems","Камни родословной"),("Forgemarks","Перековка (лига)")]
UTYPES=[("UniqueWeapons","Оружие"),("UniqueArmours","Броня"),("UniqueAccessories","Бижутерия"),("UniqueJewels","Самоцветы"),("UniqueFlasks","Флаконы"),("UniqueCharms","Талисманы"),("UniqueTablets","Скрижали"),("UniqueSanctumRelics","Реликвии")]
def current_leagues():
    # poe.ninja lists the current challenge league first; keep the first softcore one plus Standard.
    try:
        ls=[l["id"] for l in json.loads(get("https://poe.ninja/poe2/api/economy/leagues"))]
        main=next(l for l in ls if not l.startswith("HC ") and l not in ("Standard","Hardcore"))
        return [main,"Standard"]
    except Exception:
        return ["Standard"]
LEAGUES=None
def get(url):
    with urllib.request.urlopen(urllib.request.Request(url,headers=UA),timeout=30) as r: return r.read()
icons={}
out=None
os.makedirs("ic",exist_ok=True)
PREV_ICON={}   # item name -> data: URI from the previous snapshot (used when an image host is unreachable)
def icon(path,name=None):
    url=path if path.startswith("http") else "https://web.poecdn.com"+path
    if url in icons: return icons[url]
    fn="ic/"+"_".join(url.split("/")[-2:]).split(".")[0]+".webp"
    if not os.path.exists(fn):
        try:
            im=Image.open(io.BytesIO(get(url))).convert("RGBA"); im.thumbnail((36,36))
            im.save(fn,"WEBP",quality=80)
        except Exception:
            if name and name in PREV_ICON:
                k=str(len(out["icons"])); out["icons"][k]=PREV_ICON[name]; icons[url]=k; return k
            icons[url]=""; return ""
    path=url
    k=str(len(out["icons"])); icons[path]=k; out["icons"][k]="data:image/webp;base64,"+base64.b64encode(open(fn,"rb").read()).decode()
    return k
out={"icons":{},"updated":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"leagues":{}}
# usage: python3 build.py [previous prices.json]  -- leagues with no data yet (e.g. right before a launch) keep the previous snapshot
args=[a for a in sys.argv[1:] if not a.endswith(".json")]
prevf=[a for a in sys.argv[1:] if a.endswith(".json")]
LAST="/mnt/project-files/poe2/prices_last.json"   # fallback "previous" snapshot, kept by every run
if not prevf and os.path.exists(LAST): prevf=[LAST]
LEAGUES=args or current_leagues()
prev={}
if prevf:
    try: prev=json.load(open(prevf[0],encoding="utf-8"))
    except Exception as e: print("no previous prices:",e)
for _L in prev.get("leagues",{}).values():
    for _c in _L.get("cats",[]):
        for _it in _c["items"]:
            if _it.get("i") in prev.get("icons",{}): PREV_ICON.setdefault(_it["n"].split(" (")[0],prev["icons"][_it["i"]])
def to_div(core):
    # poe.ninja reports values in its "primary" currency (divine before 1.0, chaos since); convert everything to divine
    r=core.get("rates") or {}; p=core.get("primary","divine")
    if p=="divine": return 1.0, r.get("exalted")
    dv=r.get("divine")  # divine per 1 primary
    if not dv: return None, None
    return dv, (r.get("exalted")/dv if r.get("exalted") else None)
for L in list(LEAGUES)+[l for l in prev.get("leagues",{}) if l not in LEAGUES]:
    cats=[];rate=None;mult=1.0
    for t,title in TYPES:
        d=json.loads(get("https://poe.ninja/poe2/api/economy/exchange/current/overview?"+urllib.parse.urlencode({"league":L,"type":t})))
        if t=="Currency": mult,rate=to_div(d["core"])
        info={i["id"]:i for i in d["items"]}
        items=[]
        for l in d["lines"]:
            i=info.get(l["id"]); 
            if not i or not l.get("primaryValue") or not mult: continue
            items.append({"n":i["name"],"i":icon(i["image"],i["name"]) if i.get("image") else "","d":round(l["primaryValue"]*mult,6),"v":round((l.get("volumePrimaryValue") or 0)*mult,2),"c":(l.get("sparkline") or {}).get("totalChange")})
        items.sort(key=lambda x:-x["d"])
        cats.append({"t":title,"items":items})
    uq=[]
    for t,title in UTYPES:
        d=json.loads(get("https://poe.ninja/poe2/api/economy/stash/current/item/overview?"+urllib.parse.urlencode({"league":L,"type":t})))
        for x in d["lines"]:
            if not x.get("primaryValue"): continue
            uq.append({"n":x["name"],"b":x.get("baseType",""),"t":title,"d":round(x["primaryValue"]*(mult or 1),6),"lc":x.get("listingCount",0),"x":1 if x.get("corrupted") else 0,"c":(x.get("sparkLine") or {}).get("totalChange"),"i":icon(x["icon"],x["name"]) if x.get("icon") else ""})
    uq.sort(key=lambda x:-x["d"])
    dup={}
    for u in uq: dup[u["n"]]=dup.get(u["n"],0)+1
    cats.append({"t":"Уники","items":[{"n":u["n"]+(" ("+u["b"]+(", осквернён" if u["x"] else "")+")" if dup[u["n"]]>1 else ""),"i":u["i"],"d":u["d"],"v":0,"c":u["c"],"lc":u["lc"]} for u in uq]})
    if not rate or not any(c["items"] for c in cats):
        if L in prev.get("leagues",{}):
            pl=prev["leagues"][L]
            remap={}
            def re_i(x):
                o=x.get("i")
                if not o or o not in prev.get("icons",{}): return
                if o not in remap:
                    remap[o]=str(len(out["icons"])); out["icons"][remap[o]]=prev["icons"][o]
                x["i"]=remap[o]
            for c in pl["cats"]:
                for it in c["items"]: re_i(it)
            for u in pl.get("u",[]): re_i(u)
            out["leagues"][L]=pl; print("no live data for",L,"- kept previous snapshot")
        else: print("no data yet for",L,"- skipped")
        continue
    out["leagues"][L]={"rate":rate,"cats":cats,"u":uq}
out["leagues"]=dict(sorted(out["leagues"].items(),key=lambda kv:(kv[0] in ("Standard","Hardcore"),)))  # challenge league first
json.dump(out,open("prices.json","w"),ensure_ascii=False,separators=(",",":"))
if out["leagues"]:
    try: json.dump(out,open(LAST,"w"),ensure_ascii=False,separators=(",",":"))
    except Exception: pass
print(os.path.getsize("prices.json"), {L:(v["rate"],sum(len(c["items"]) for c in v["cats"])) for L,v in out["leagues"].items()})
