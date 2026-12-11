# Оценщик цен PoE2

Инструменты для оценки цен в Path of Exile 2.

## Что здесь

| Папка | Что это |
|---|---|
| `page/index.html` | Страница-оценщик (вкладки: Предмет, Ресурсы, Крафт, Механики, Руны Алдура, Моды, Сравнение двух вещей). Рабочая версия живёт на claude.ai, там же работают распознавание скринов и оценка через Claude. |
| `scripts/build_prices.py` | Собирает цены ресурсов и уников с poe.ninja в `prices.json` (нужен Python 3 и Pillow). |
| `userscript/poe2-trade-helper.user.js` | Скрипт для Tampermonkey: панель «Вставить предмет» на трейд-сайте PoE2. |

## Скрипт для трейд-сайта

1. Поставь расширение [Tampermonkey](https://www.tampermonkey.net/) в браузер.
2. Открой ссылку установки: <https://raw.githubusercontent.com/NikitaGomzyakov/poe2-price-tool/main/userscript/poe2-trade-helper.user.js> и нажми «Установить».
3. В игре наведи на предмет, нажми Ctrl+Alt+C (или Ctrl+C).
4. Открой <https://www.pathofexile.com/trade2>, вставь текст в панель справа внизу и нажми «Найти похожие».

Новые версии скрипта Tampermonkey подтягивает сам.
