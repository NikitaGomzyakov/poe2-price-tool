import json, urllib.request, urllib.parse, base64, io, sys, time, os
from PIL import Image
UA={"User-Agent":"poe2-price-helper/0.1"}
TYPES=[("Currency","Валюта"),("Ritual","Знамения"),("Essences","Эссенции"),("Delirium","Делириум"),("Breach","Разлом"),("Abyss","Бездна"),("Expedition","Экспедиция"),("Runes","Руны"),("SoulCores","Ядра душ"),("Idols","Идолы"),("Fragments","Фрагменты"),("Verisium","Веризий"),("UncutGems","Неогранённые камни"),("LineageSupportGems","Камни родословной")]
UTYPES=[("UniqueWeapons","Оружие"),("UniqueArmours","Броня"),("UniqueAccessories","Бижутерия"),("UniqueJewels","Самоцветы"),("UniqueFlasks","Флаконы"),("UniqueCharms","Талисманы")]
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
def icon(path):
    path=path.replace("https://web.poecdn.com","")
    if path in icons: return icons[path]
    fn="ic/"+path.split("/")[-2]+".webp"
    if not os.path.exists(fn):
        im=Image.open(io.BytesIO(get("https://web.poecdn.com"+path))).convert("RGBA"); im.thumbnail((36,36))
        im.save(fn,"WEBP",quality=80)
    k=str(len(icons)); icons[path]=k; out["icons"][k]="data:image/webp;base64,"+base64.b64encode(open(fn,"rb").read()).decode()
    return k
out={"icons":{},"updated":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"leagues":{}}
LEAGUES=sys.argv[1:] or current_leagues()
for L in LEAGUES:
    cats=[];rate=None
    for t,title in TYPES:
        d=json.loads(get("https://poe.ninja/poe2/api/economy/exchange/current/overview?"+urllib.parse.urlencode({"league":L,"type":t})))
        if t=="Currency": rate=d["core"]["rates"].get("exalted")
        info={i["id"]:i for i in d["items"]}
        items=[]
        for l in d["lines"]:
            i=info.get(l["id"]); 
            if not i or not l.get("primaryValue"): continue
            items.append({"n":i["name"],"i":icon(i["image"]) if i.get("image") else "","d":round(l["primaryValue"],6),"v":round(l.get("volumePrimaryValue") or 0,2),"c":(l.get("sparkline") or {}).get("totalChange")})
        items.sort(key=lambda x:-x["d"])
        cats.append({"t":title,"items":items})
    uq=[]
    for t,title in UTYPES:
        d=json.loads(get("https://poe.ninja/poe2/api/economy/stash/current/item/overview?"+urllib.parse.urlencode({"league":L,"type":t})))
        for x in d["lines"]:
            if not x.get("primaryValue"): continue
            uq.append({"n":x["name"],"b":x.get("baseType",""),"t":title,"d":round(x["primaryValue"],6),"lc":x.get("listingCount",0),"x":1 if x.get("corrupted") else 0,"c":(x.get("sparkLine") or {}).get("totalChange"),"i":icon(x["icon"]) if x.get("icon") else ""})
    uq.sort(key=lambda x:-x["d"])
    dup={}
    for u in uq: dup[u["n"]]=dup.get(u["n"],0)+1
    cats.append({"t":"Уники","items":[{"n":u["n"]+(" ("+u["b"]+(", осквернён" if u["x"] else "")+")" if dup[u["n"]]>1 else ""),"i":u["i"],"d":u["d"],"v":0,"c":u["c"],"lc":u["lc"]} for u in uq]})
    out["leagues"][L]={"rate":rate,"cats":cats,"u":uq}
json.dump(out,open("prices.json","w"),ensure_ascii=False,separators=(",",":"))
print(os.path.getsize("prices.json"), {L:(v["rate"],sum(len(c["items"]) for c in v["cats"])) for L,v in out["leagues"].items()})
