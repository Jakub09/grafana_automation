# Raporty

Raport to katalog w `reports/` (`REPORTS_PATH`) z plikiem `report.json` i szablonem HTML:

```
reports/
  weekly-storage/
    report.json        definicja: wykresy, zapytania, zakresy dat, pliki, e-mail
    template.html      wygląd (może być wspólny dla wielu raportów)
  monthly-storage/
    report.json
    template.html
```

Identyfikatorem raportu jest nazwa katalogu (`report run weekly-storage`). Raportów może być dowolnie wiele.

## Nowy raport w 5 krokach

```bash
cp -r reports/monthly-storage reports/moj-raport       # 1. kopia istniejącego
code reports/moj-raport/report.json                    # 2. tytuł, wykresy, zapytania, zakres, odbiorcy
ga report validate moj-raport                          # 3. sprawdzenie
ga report run moj-raport --no-email                    # 4. podgląd: otwórz wygenerowany HTML/PDF
crontab -e                                             # 5. harmonogram, np. 0 7 * * 1 ... report run moj-raport
```

W VS Code plik `report.json` ma podpowiedzi kluczy, opisy i walidację (pole `"$schema"`).

## Plik `report.json`

```jsonc
{
  "$schema": "../../schemas/report.schema.json",
  "title": "Tygodniowy raport zajętości storage",
  "description": "Zajętość storage groups z ostatniego tygodnia.",
  "template": "template.html",
  "timeRange": { "from": "now-7d/d", "to": "now-1d/d" },
  "charts": [
    {
      "id": "lpar1-total",
      "title": "LPAR1 - wszystkie SG",
      "unit": "decgbytes",
      "yLabel": "Zajętość",
      "queries": [
        { "alias": "$tag_SGN",
          "query": "SELECT mean(\"VAL\") FROM \"HF.STG_SPACE\" WHERE \"LPAR\" = 'LPAR1' AND $timeFilter GROUP BY time($__interval), \"SGN\" fill(null)" }
      ]
    },
    {
      "id": "lpar1-sg1-miesiac",
      "title": "LPAR1 / SG1 - poprzedni miesiąc",
      "timeRange": { "from": "now-1M/M", "to": "now-1M/M" },
      "interval": "6h",
      "unit": "decgbytes",
      "queries": [
        { "alias": "Typ 1", "color": "blue",   "query": "SELECT mean(\"VAL\") FROM \"HF.STG_SPACE\" WHERE \"LPAR\" = 'LPAR1' AND \"SGN\" = 'SG1' AND \"MYTYPE\" = '1' AND $timeFilter GROUP BY time($__interval) fill(null)" },
        { "alias": "Typ 2", "color": "orange", "query": "SELECT mean(\"VAL\") FROM \"HF.STG_SPACE\" WHERE \"LPAR\" = 'LPAR1' AND \"SGN\" = 'SG1' AND \"MYTYPE\" = '2' AND $timeFilter GROUP BY time($__interval) fill(null)" }
      ]
    },
    { "id": "z-grafany", "title": "Panel z Grafany", "panel": { "dashboardUid": "1ac0590c7fce92", "panelId": 2 } }
  ],
  "output": {
    "formats": ["html", "pdf"],
    "directory": "/srv/raporty/{id}",
    "fileName": "{id}-{date}",
    "pdf": { "format": "A4", "landscape": false }
  },
  "email": {
    "enabled": true,
    "recipients": ["storage-team@firma.pl"],
    "subject": "[RAPORT] {title} - {date}",
    "attachPdf": true
  }
}
```

### Poziom raportu

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `title` | – (wymagany) | tytuł (`{{REPORT_TITLE}}`, temat maila) |
| `description` | – | opis (`{{REPORT_DESCRIPTION}}`) |
| `template` | `template.html` | szablon HTML, ścieżka względem katalogu raportu (np. `../wspolny/template.html`) |
| `timeRange` | `"7d"` | domyślny zakres dat wszystkich wykresów |
| `compare` | – | domyślne porównanie wszystkich wykresów, np. `{ "years": 3 }` ([niżej](#porównanie-z-tym-samym-okresem-w-poprzednich-latach)) |
| `events` | – | wykrywanie nagłych wzrostów i spadków na wszystkich wykresach ([niżej](#nagłe-wzrosty-i-spadki-z-wyjaśnieniami)) |
| `charts` | `[]` | lista wykresów (raport musi mieć wykres albo ranking) |
| `rankings` | `[]` | rankingi serii, np. najszybciej rosnące SG ([niżej](#rankingi-najszybciej-rosnące-serie)) |
| `forecasts` | `[]` | prognozy największej zajętości na lata naprzód ([niżej](#prognoza-największej-zajętości-na-5-lat)) |
| `output` | | zapis plików (niżej) |
| `email` | | wysyłka (niżej) |

### Wykres (`charts[]`)

| Klucz | Znaczenie |
|---|---|
| `id` | identyfikator do szablonu: `{{CHART:id}}`, `{{TABLE:id}}`, `{{TITLE:id}}`, `{{PERIOD:id}}` |
| `title` | tytuł wykresu (domyślnie `id` albo tytuł panelu) |
| `queries` | **własne zapytania** jak w Grafanie: `{ refId?, alias, query, unit?, color?, dashed?, hidden? }`, a także wyrażenia (`expression`, `threshold`) i analizy (`analysis`: trend, średnia krocząca, prognoza) ([niżej](#zapytania-jak-w-grafanie-refid-wyrażenia-i-analizy)) |
| `panel` | **albo** zapytania z istniejącego panelu Grafany: `{ dashboardUid, panelId }` |
| `blueprint` | **albo** wykresy generowane ze schematu danych, bez pisania zapytań ([niżej](#wykresy-z-blueprintu-bez-pisania-zapytań)) |
| `timeRange` | własny zakres tego wykresu (nadpisuje zakres raportu) |
| `interval` | stała agregacja, np. `"1h"`, `"1d"`; domyślnie dobierana do zakresu (ok. 500 punktów) |
| `unit` | jednostka Grafany: `decgbytes` (automatyczne GB/TB/PB), `percent` (0-100), `percentunit` (0-1, pokazywane jako %)… |
| `yLabel` | opis osi Y |
| `database` | baza InfluxDB, gdy inna niż `INFLUXDB_DATABASE` |
| `analyses` | analizy nakładane na wykres: trend, średnia krocząca, linia progu ([niżej](#analizy-trend-średnia-krocząca-próg)) |
| `compare` | porównanie z poprzednim okresem ([niżej](#porównanie-z-poprzednim-okresem)) albo z poprzednimi latami ([niżej](#porównanie-z-tym-samym-okresem-w-poprzednich-latach)); bez tego pola obowiązuje `compare` raportu, `false` je wyłącza |
| `events` | wykrywanie nagłych wzrostów i spadków ([niżej](#nagłe-wzrosty-i-spadki-z-wyjaśnieniami)); bez tego pola obowiązuje `events` raportu, `false` je wyłącza |
| `attention` | warunki „wymaga uwagi” ([niżej](#wymaga-uwagi-i-sekcje-warunkowe)) |
| `width`, `height` | rozmiar wykresu w pikselach (domyślnie 1200 × 600) |

**Zapytania** to InfluxQL z makrami Grafany, które aplikacja podstawia:

- `$timeFilter` to zakres dat wykresu (musi być w `WHERE`),
- `$__interval` to interwał agregacji (`GROUP BY time($__interval)`),
- alias może zawierać `$tag_NAZWA`, np. `"$tag_SGN"`. Zapytanie z `GROUP BY ..., "SGN"` daje wtedy osobną serię
  na każdy storage group z nazwą w legendzie.

Zapytanie najwygodniej przygotować w Grafanie (*Explore* albo edycja panelu, tryb *raw query*) i skopiować.
W JSON cudzysłowy w zapytaniu trzeba zapisać jako `\"`.

**Kolory:** nazwy z Grafany (`red`, `blue`, `green`, `orange`, `yellow`, `purple`, także `dark-red`, `light-blue`…)
albo `#RRGGBB`. Bez koloru kolejne serie dostają kolory z palety Grafany.

## Zapytania jak w Grafanie: refId, wyrażenia i analizy

Lista `queries` działa jak zakładka *Queries* panelu Grafany. Każdy element ma `refId` (A, B, C…) i jest **jednym**
z czterech rodzajów:

| Rodzaj | Klucz | Przykład | Wynik |
|---|---|---|---|
| zapytanie | `query` | `"SELECT max(\"VAL\") FROM ... GROUP BY time($__interval)"` | serie z InfluxDB |
| Math | `expression` | `"$A / $B"`, `"$A - $B"`, `"($A / $B) * 100"` (działania + - * / i nawiasy) | działanie punkt po punkcie na seriach (jak *Expression → Math*) |
| Threshold | `threshold` | `{ "input": "C", "evaluator": "gt", "value": 0.9 }` | 1, gdy warunek spełniony, inaczej 0 (jak *Expression → Threshold*); `evaluator`: `gt`, `lt`, `within_range`, `outside_range` (te dwa z `"range": [od, do]`) |
| analiza | `analysis` | `{ "type": "forecast", "input": "A", "horizon": "1y" }` | nowe serie wyliczone z serii `input`: trend, średnia krocząca, prognoza… |

Wspólne pola:

| Pole | Znaczenie |
|---|---|
| `refId` | nazwa do odwołań (`$A`, `"input": "A"`); domyślnie kolejne litery A, B, C… pomijając już użyte |
| `alias` | nazwa w legendzie (w zapytaniu z `GROUP BY` może zawierać `$tag_NAZWA`); przy analizie zastępuje domyślną etykietę |
| `unit` | jednostka tej serii, gdy inna niż wykresu, np. `percentunit` dla `$A / $B` na wykresie w GB. Seria trafia wtedy na **prawą oś Y** |
| `color`, `dashed` | kolor (nazwa z Grafany albo `#RRGGBB`) i linia przerywana |
| `hidden` | serii nie rysuje się na wykresie ani nie pokazuje w tabeli, ale wyrażenia i analizy mogą z niej korzystać (odpowiednik „oka” w Grafanie) |

Przykład: zajętość w GB, pojemność jako przerywana linia, procent zajętości (ukryty, wejście dla progu),
średnia 30-dniowa, trend i prognoza na rok:

```json
"queries": [
  { "refId": "A", "alias": "USED.GB",  "query": "SELECT max(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = 'LPAR1' AND \"SGN\" = 'SG2' AND \"MTYPE\" = 'USED.GB' AND $timeFilter GROUP BY time($__interval) fill(none)" },
  { "refId": "B", "alias": "TOTAL.GB", "query": "SELECT max(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = 'LPAR1' AND \"SGN\" = 'SG2' AND \"MTYPE\" = 'TOTAL.GB' AND $timeFilter GROUP BY time($__interval) fill(none)", "color": "purple", "dashed": true },
  { "refId": "C", "alias": "Zajętość", "expression": "$A / $B", "unit": "percentunit", "hidden": true },
  { "refId": "D", "alias": "Powyżej 90%", "threshold": { "input": "C", "evaluator": "gt", "value": 0.9 }, "unit": "bool", "color": "red" },
  { "refId": "E", "alias": "Średnia 30 dni", "analysis": { "type": "moving-average", "input": "A", "window": "30d" } },
  { "refId": "F", "alias": "Trend", "analysis": { "type": "trend", "input": "A", "forecast": "90d", "threshold": 15000 } },
  { "refId": "G", "alias": "Prognoza {quantile}", "analysis": { "type": "forecast", "input": "A", "horizon": "1y", "quantiles": ["p50", "p95"], "capacity": 15000 } }
]
```

Analizy w `analysis` (`input` to refId serii wejściowej; reszta opcji jak w [`analyses`](#analizy-trend-średnia-krocząca-próg)):

| `type` | Opcje | Wynik |
|---|---|---|
| `trend` | `forecast`, `threshold`, `showRate` | linia regresji liniowej i notatka z tempem / datą osiągnięcia progu |
| `moving-average` | `window`, `hideSource` | średnia krocząca |
| `forecast` | `horizon` (domyślnie `"1y"`), `quantiles` (`p05`, `p50`, `p95`, `p99`; domyślnie `["p50", "p95"]`), `simulations` (domyślnie 1000), `trendModel` (`theil-sen` domyślnie, `linear`, `loess`, `quantile`, `auto`), `capacity`, `seed` | linie kwantyli przyszłej wartości z symulacji Monte Carlo (trend, odchylenia, skoki z EVT, zmiany tempa); notatka z maksimum P50/P95 w horyzoncie i, z `capacity`, z prawdopodobieństwem przekroczenia |
| `threshold` | `value` | pozioma linia progu |
| `threshold-crossing` | `value`, `evaluator` | pionowa linia w chwili ostatniego przekroczenia progu |
| `peaks` | `limit`, `distance`, `prominence`, `minSigmas`, `markers` | najistotniejsze szczyty jako znaczniki i notatka z datami (alias = nazwa serii w notatce) |

Uwagi:

- `{quantile}` w aliasie prognozy zamienia się na P5/P50/P95/P99 (jedna seria na każdy kwantyl). Bez niego,
  przy kilku kwantylach, nazwa kwantyla jest dopisywana na końcu.
- Analiza jest liczona z serii `input` takiej, jak ją zwróciła baza albo wyrażenie, więc może też działać na
  wyniku Math, np. trend procentu zajętości: `{ "analysis": { "type": "trend", "input": "C" } }`.
- Wyrażenia i analizy mogą odwoływać się tylko do refId z tego samego wykresu. Literówka w odwołaniu jest błędem
  przy `report validate`.
- `forecast` na wykresie to wersja skrócona. Pełna analiza (tabele, backtest, EVT, wnioski) to sekcja
  [`forecasts`](#prognoza-największej-zajętości-na-5-lat).
- Stary zapis `{ alias, query, color }` oraz lista `analyses` działają bez zmian.
- Przykłady: `dev/reports/expressions-dev/report.json`, `reports/sg-report` (jedna SG: trend, prognoza 90 dni, prognoza 5 lat),
  `reports/sg-peaks-forecast` (jedna SG: 5 lat historii ze szczytami i średnią 30 dni, prognoza 5 lat).

## Analizy: trend, średnia krocząca, próg

Każdy wykres może mieć listę `analyses`. Analizy działają na seriach pobranych z bazy i dodają do wykresu serie
pochodne oraz notatki pod wykresem (`{{NOTES:id}}`, a w `{{CHARTS}}` automatycznie).

```jsonc
"analyses": [
  { "type": "moving-average", "window": "24h" },                                   // średnia obok surowych danych
  { "type": "trend", "series": ["Typ 1"], "forecast": "30d", "threshold": 2048 },  // trend z prognozą i datą progu
  { "type": "threshold", "value": 2048, "label": "Limit 2 TB" }                    // pozioma linia
]
```

| Typ | Opcje | Wynik |
|---|---|---|
| `trend` | `forecast` (np. `"30d"`, `"3M"`: przedłużenie linii w przyszłość, oś czasu się poszerza), `threshold` (próg w jednostkach danych, np. GB), `showRate` (domyślnie `true`) | przerywana linia regresji liniowej; notatka np. „SG1: trend +7,89 GB/dobę, osiągnie 2 TB ok. 19.10.2026” (albo „próg już przekroczony”, „nie osiągnie (trend malejący)”) |
| `moving-average` | `window` (np. `"6h"`, `"24h"`, `"7d"`), `hideSource` (domyślnie `false`) | średnia z okna czasowego w każdym punkcie; ciemniejszy odcień obok surowej serii albo, z `hideSource: true`, zamiast niej |
| `threshold` | `value` (w jednostkach danych) | pozioma przerywana linia przez cały zakres |
| `threshold-crossing` | `value`, `evaluator` (`gt`/`lt`), `fallbackTime` | pionowa przerywana linia w chwili ostatniego przekroczenia progu przez serie, które są teraz poza progiem; notatka z datą (tego samego mechanizmu używa mail z alertem) |
| `peaks` | `limit` (domyślnie 5), `distance` (domyślnie `"7d"`: z bliższych szczytów zostaje wyższy), `prominence` (minimalna wysokość ponad tło w jednostkach danych; domyślnie automatycznie: `minSigmas` = 3 typowe zmiany dzień do dnia), `markers` (domyślnie `true`) | wykrywanie szczytów: pionowe znaczniki z wartością i notatka „SG1: szczyty (3), od najistotniejszego:” z podpunktem na każdy szczyt, np. „13.10.2026: 10,29 TB (+410 GB ponad tło)”. Istotność liczona względem podstaw po bokach, więc działa także na rosnącym trendzie |

Opcje wspólne dla wszystkich analiz:

| Opcja | Znaczenie |
|---|---|
| `series` | do których serii zastosować (etykiety lub wzorce z `*`, np. `["SG*"]`); domyślnie wszystkie |
| `color` | kolor serii wynikowych; domyślnie ciemniejszy odcień serii źródłowej (linia progu: czerwony) |
| `label` | etykieta w legendzie; `{series}` = etykieta serii źródłowej, np. `"{series} (wygładzona)"` |

Uwagi:

- Analizy wykonują się w podanej kolejności, zawsze na **surowych** danych (trend po średniej kroczącej liczy się
  z danych, nie ze średniej).
- **Tabela statystyk** (`{{TABLE:id}}`) zawsze pokazuje surowe serie, także ukryte przez `hideSource`.
- Progi (`threshold`) podaje się w jednostkach danych w bazie, np. GB dla `decgbytes`, a nie w jednostce
  wyświetlanej (TB).
- Literówka w nazwie opcji albo nieznany `type` to błąd przy wczytaniu raportu; edytor podpowiada dostępne analizy
  i ich opcje.
- Kolejne rodzaje analiz można dopisać w kodzie ([architektura.md](architektura.md#jak-dodać-własną-analizę-wykresu)).

## Porównanie z poprzednim okresem

```jsonc
{ "id": "lpar1", "title": "LPAR1", "unit": "decgbytes", "queries": [ ... ],
  "compare": "previous" }
```

Te same zapytania są wykonywane drugi raz dla okresu porównawczego. Wynik:

- na wykresie każda seria dostaje „bliźniaka” z okresu porównawczego (ten sam kolor, linia przerywana, w legendzie
  np. `SG1 (poprzedni okres)`), przesuniętego na oś czasu bieżącego okresu,
- w tabeli `{{TABLE:id}}` są dwie dodatkowe kolumny: średnia z okresu porównawczego i zmiana średniej
  (np. `+0,07 (+2,1%)`).

| Wartość `compare` | Okres porównawczy |
|---|---|
| `"previous"` | tej samej długości tuż przed (raport 7 dni → 7 dni wcześniej); dla miesięcy i kwartałów, które mają różną długość, użyj `"1M"` / `"1Q"` |
| `"1M"`, `"1Q"`, `"7d"`, `"1y"` | przesunięcie kalendarzowe; cały wrzesień z `"1M"` → cały sierpień, z `"1y"` → wrzesień rok wcześniej |
| `{ "period": "1M", "overlay": false, "label": "sierpień" }` | pełna forma: `overlay: false` daje tylko kolumny w tabeli, bez serii na wykresie; `label` to opis w legendzie i tabeli, `{period}` w nim to okres porównawczy (np. `Q2 2026`) |

## Porównanie z tym samym okresem w poprzednich latach

```jsonc
{ "title": "Raport miesięczny", "timeRange": { "from": "now-1M/M", "to": "now-1M/M" },
  "compare": { "years": 3 },          // wszystkie wykresy: wrzesień 2026 z wrześniem 2025, 2024 i 2023
  "charts": [
    { "id": "a", "queries": [ ... ] },
    { "id": "b", "queries": [ ... ], "compare": { "years": 1, "label": "wrzesień {year}" } },  // własne ustawienie
    { "id": "c", "queries": [ ... ], "compare": false }                                        // bez porównania
  ] }
```

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `years` | – (wymagany) | ile poprzednich lat (1-10) |
| `overlay` | `true` | rysuj poprzednie lata na wykresie (linie przerywane); `false` - tylko tabela |
| `label` | `"{year}"` | opis okresu w legendzie i tabeli, musi zawierać `{year}` (zakres na przełomie roku to np. `2025/2026`) albo `{period}` (np. `Q3 2025`, `09.2025`) |

- **Wykres:** poprzednie lata leżą na osi bieżącego okresu, dzień pod dniem (te same daty, także w latach przestępnych;
  29 lutego bez odpowiednika jest pomijany). Przy jednej serii każdy rok ma własny kolor, przy kilku - jaśniejszy
  odcień koloru serii (im dawniej, tym jaśniejszy).
- **Tabela** (`{{TABLE:id}}`, także PDF): dla każdej serii wiersz bieżącego okresu i wiersz na każdy rok: ostatnia, min,
  max, średnia, **zmiana średniej r/r** (względem roku poprzedniego) i - gdy lat jest więcej niż jeden - zmiana średniej
  od tego roku do bieżącego okresu. Rok bez danych (np. krótsza retencja InfluxDB) to `brak danych`.
- Porównywane są te same daty, więc w zakresach tygodniowych dni tygodnia się nie pokrywają.
- Okres niedokończony porównuj do teraz: `{ "from": "now/M" }` to bieżący miesiąc do dziś i te same dni rok temu.
  Z `"to": "now/M"` niepełny miesiąc byłby porównany z całym.
- Każdy rok to dodatkowy komplet zapytań wykresu do InfluxDB.
- Działa też dla wykresów z panelu Grafany i z blueprintu. Przykład: `dev/reports/years-dev`.

## Nagłe wzrosty i spadki z wyjaśnieniami

Aplikacja wykrywa na wykresach duże nagłe zmiany, oznacza je i zapisuje w **`events.json`** obok `report.json`.
Tam dopisujesz, skąd się wzięły; wyjaśnienia pojawiają się pod tabelą statystyk (HTML, mail, PDF).
Gotowy przykład obu plików: `config/report-events.example/` (jest też w archiwum jednoplikowym).

### 1. Jakie zmiany wykrywać (`report.json`)

```jsonc
"events": {                                  // na poziomie raportu albo wykresu ("events": false - bez wykrywania)
  "rise": { "percent": 10, "value": 200 },   // wzrost o co najmniej 10% ORAZ 200 GB
  "fall": { "percent": 5 },                  // spadek o co najmniej 5%
  "window": "1d",                            // w ciągu doby
  "series": ["LPAR1*"]                       // tylko te serie
}
```

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `rise`, `fall` | – (co najmniej jedno) | progi wzrostów / spadków; bez pola dany kierunek nie jest wykrywany |
| `rise.percent` | – | zmiana o co najmniej tyle procent wartości sprzed zmiany |
| `rise.value` | – | zmiana o co najmniej tyle w jednostkach danych (np. GB dla `decgbytes`) |
| `rise.sigmas` | – | zmiana tyle razy większa od typowej zmiany między punktami serii; próg sam dopasowuje się do serii |
| `window` | `"1d"` | w jakim czasie zmiana jest „nagła”; skoki tej samej serii bliżej siebie to jedno zdarzenie |
| `series` | wszystkie | etykiety serii albo wzorce z `*` |

Podane progi muszą być spełnione **wszystkie**. Skok po przerwie w danych (dłuższej niż `window` i 3 typowe odstępy
punktów) nie jest zdarzeniem. Serie porównawcze (`compare`) i analizy nie są przeszukiwane.

### 2. Wykrycie

Zdarzenia zapisuje każde `report run`. Żeby opisać je przed wysyłką, uruchom samo wykrywanie:

```bash
ga report events sg-report                 # wykrywa, zapisuje i wypisuje listę (nowe / bez wyjaśnienia / opisane / wykluczone)
ga report events sg-report --dry-run       # tylko lista
ga report events sg-report --from 2026-10-01 --to 2026-10-31
```

### 3. Wyjaśnienia i wykluczenia (`events.json`)

Zmieniasz tylko dwa pola (VS Code podpowiada je ze schematu):

```jsonc
{ "id": "gb-20261103-wzrost-a1b2c3", "chart": "gb", "series": "USED.GB", "type": "wzrost", "time": "2026-11-03 01:00",
  "from": 9100, "to": 10290, "summary": "8,89 TB → 10,05 TB (+13,1%)",
  "description": "Migracja danych z LPAR3 (CHG-000123)",   // wyjaśnienie pod tabelą; \n = nowy wiersz
  "exclude": false }                                       // true = zostaje na wykresie, ale bez numeru i opisu
```

| Stan | Na wykresie | Pod tabelą |
|---|---|---|
| nowe, bez wyjaśnienia | trójkąt z numerem i pionowa linia | wiersz z „–” |
| z wyjaśnieniem | trójkąt z numerem i pionowa linia | wiersz z wyjaśnieniem |
| `"exclude": true` | mały pusty trójkąt, bez numeru i linii | nic |

- Kolejne raporty rozpoznają zapisane zdarzenie po wykresie, serii, kierunku i czasie (z tolerancją `window`, co najmniej
  2 odstępy punktów) i odświeżają tylko liczby. Opis, wykluczenie, `id` i `time` zostają.
- Po zmianie progów z okresu raportu znikają zdarzenia, których nie opisano ani nie wykluczono. **Opisane zostają**
  w pliku i na wykresie, nawet gdy progi już ich nie łapią.
- Zdarzenie można dopisać ręcznie (`chart`, `series`, `type`, `time`, `description`); `id` nada aplikacja.
- Plik jest zapisywany dopiero na końcu raportu na podstawie aktualnej treści, więc wyjaśnienie dopisane w trakcie nie ginie.
  Uszkodzony plik nie jest nadpisywany: raport powstaje bez wyjaśnień, błąd jest w logu i w `report validate`.
- `events.json` powstaje i jest edytowany **na serwerze**: nie ma go w gicie ani w archiwum (ani `--update`, ani `--force` go nie nadpiszą).
  Warto objąć go kopią zapasową. Użytkownik aplikacji musi móc pisać w `reports/`
  (usługa systemd: `ReadWritePaths`, [instalacja.md](instalacja.md)).
- `GET /api/reports/:id/render` i `report run --dry-run` nie zapisują zdarzeń.

## Rankingi: najszybciej rosnące serie

Ranking to tabela serii ułożona według tempa wzrostu (albo zmiany, albo ostatniej wartości). Nie ma wykresu.
W szablonie: `{{RANKING:id}}` albo `{{RANKINGS}}` (wszystkie rankingi z nagłówkami).

```jsonc
"rankings": [
  {
    "id": "top-growth",
    "title": "Najszybciej rosnące storage groupy",
    "unit": "decgbytes",
    "timeRange": "30d",
    "interval": "1d",
    "metric": "rate",
    "limit": 10,
    "threshold": 2048,
    "queries": [
      { "alias": "$tag_LPAR / $tag_SGN",
        "query": "SELECT mean(\"VAL\") FROM \"HF.STG_SPACE\" WHERE \"MYTYPE\" = '1' AND $timeFilter GROUP BY time($__interval), \"LPAR\", \"SGN\" fill(none)" }
    ]
  }
]
```

Każda seria zwrócona przez zapytanie (tu: każda para LPAR / SG) to jeden wiersz z kolumnami: początek, koniec,
zmiana, zmiana %, tempo na dobę i, przy podanym `threshold`, data osiągnięcia progu według trendu. Zamiast
`queries` można podać `"blueprint": "storage-space"` (z opcjonalnymi `dashboards` / `panels`). Ranking obejmuje
wtedy wszystkie serie wszystkich paneli schematu.

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `metric` | `rate` | `rate` to tempo na dobę z trendu liniowego (odporne na pojedyncze skoki), `change` to zmiana w okresie, `change-percent` to zmiana w %, `last` to ostatnia wartość |
| `order` | `desc` | `desc` stawia największe na górze, `asc` najmniejsze |
| `limit` | `10` | liczba wierszy |
| `threshold` | – | próg (jednostki danych, np. GB): kolumna „Osiągnie …” |
| `unit`, `timeRange`, `interval`, `database`, `attention` | | jak przy wykresie |

## Prognoza największej zajętości (na 5 lat)

Prognoza odpowiada na pytanie: **ile najwięcej miejsca może być zajęte w ciągu kolejnych N lat**, a nie tylko
„ile będzie na ostatni dzień”. Wejściem są pomiary dzienne z kilku lat (najlepiej 5). Wynikiem jest rozkład
maksimum z tysięcy symulowanych scenariuszy: P50, P95, P99, prawdopodobieństwo przekroczenia pojemności i
maksima w kolejnych latach.

```jsonc
"forecasts": [
  {
    "id": "sg5y",
    "title": "Zajętość SG - prognoza 5 lat",
    "unit": "decgbytes",
    "timeRange": "5y",          // historia
    "horizon": "5y",            // horyzont prognozy
    "capacity": { "query": "SELECT max(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"MTYPE\" = 'TOTAL.GB' AND $timeFilter GROUP BY time($__interval), \"LPAR\", \"SGN\" fill(none)" },
    "attentionProbability": 0.1, // "wymaga uwagi", gdy P(przekroczenia pojemności) >= 10%
    "details": 5,               // pełna analiza dla 5 najbardziej zagrożonych serii
    "queries": [
      { "alias": "$tag_LPAR / $tag_SGN",
        "query": "SELECT max(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"MTYPE\" = 'USED.GB' AND $timeFilter GROUP BY time($__interval), \"LPAR\", \"SGN\" fill(none)" }
    ]
  }
]
```

W szablonie: `{{FORECAST:id}}` albo `{{FORECASTS}}`. Zapytanie z `GROUP BY` tagu daje osobną analizę każdej serii
(np. każdego SG). Historia jest zawsze pobierana z interwałem 1 dzień, a z kilku pomiarów w ciągu dnia brane jest
maksimum. Pojemność z zapytania jest dopasowywana do serii po etykiecie (ten sam `alias`); może to być też liczba,
np. `"capacity": 20000`.

### Co jest w raporcie

1. **Tabela zbiorcza** wszystkich serii, od najbardziej zagrożonej: ostatnia wartość, tempo trendu, model,
   maksimum P50/P95/P99, pojemność, prawdopodobieństwo jej przekroczenia i data, w której osiągnie ją sam trend.
2. Dla `details` najbardziej zagrożonych serii:
   - **wykres**: historia, trend z przedłużeniem, wachlarz prognozy (P50, P95, P99), pojemność, punkty zmiany tempa,
   - **wnioski** w zwykłym języku (np. „Z prawdopodobieństwem 95% największa zajętość w ciągu 5 lat nie przekroczy
     25,9 TB”),
   - tabele: rozkład maksimum, maksima w kolejnych latach, porównanie modeli trendu, analiza danych, odchylenia
     od trendu, ekstrema (EVT, dobór progu), punkty zmiany tempa, największe zdarzenia, walidacja historyczna.

### Metoda (krok po kroku)

| Etap | Co się dzieje | Narzędzia |
|---|---|---|
| 1. Analiza danych (EDA) | braki i luki (do `maxGapDays` uzupełniane interpolacją), duplikaty, wartości ujemne, „zamrożony” pomiar, nietypowe przyrosty | statystyki opisowe, percentyle, histogram, przyrosty dzień do dnia, odporny z-score na MAD |
| 2. Trend | porównanie modeli: liniowy, **Theil-Sen** (odporny na wartości odstające), **LOESS** (śledzi zmiany tempa), regresja kwantylowa (P95, porównawczo). `trendModel: "auto"` wybiera model z najmniejszym błędem prognozy w backteście | MAE, RMSE, backtest |
| 3. Odchylenia od trendu | reszty, ich pamięć dzień do dnia (AR(1)), autokorelacja | ACF, MAD |
| 4. Ekstrema | największe szczyty odchyleń, odróżnione od codziennych wahań | detekcja szczytów z istotnością (*prominence*) i minimalnym odstępem |
| 5. EVT | skoki ponad typową zmienność: **Peaks Over Threshold** z rozkładem **GPD** (MLE, start z PWM), deklasteryzacja zdarzeń, diagnostyka progu dla kilku kwantyli, poziom zwrotu „raz na 5 lat” | POT/GPD |
| 6. Zmiany tempa | punkty zmiany tempa wzrostu (np. po migracji), wykrywane na tygodniowych medianach (odporne na chwilowe skoki); z `trendFromLastChange: true` trend liczony od ostatniej zmiany | segmentacja binarna z karą BIC |
| 7. Monte Carlo | `simulations` ścieżek na cały horyzont: trend (nachylenie z **bootstrapu blokowego**) + odchylenia AR(1) z losowymi innowacjami (zwykłe z bootstrapu blokowego, duże z GPD) + **zmiany reżimu** (tempo może się zmienić z częstością i o wielkość jak w historii). Z każdej ścieżki brane jest maksimum | symulacja, bootstrap |
| 8. Walidacja | backtest z przesuwanym oknem: prognoza maksimum z danych „do dnia X” porównana z tym, co się potem stało; pokrycie przedziału P95, błąd P50, stabilność nachylenia | backtest |

Wyniki są **powtarzalne**: ten sam raport z tymi samymi danymi i `seed` daje te same liczby.

### Opcje

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `timeRange`, `horizon` | `5y`, `5y` | historia i horyzont (`"18M"`, `"365d"`…) |
| `simulations` | `2000` | ścieżki Monte Carlo na serię (więcej = dokładniejsze P99, dłużej) |
| `trendModel` | `auto` | `linear`, `theil-sen`, `loess`, `quantile` albo `auto` |
| `trendFromLastChange` | `false` | trend od ostatniej zmiany tempa, jeśli segment ma co najmniej rok |
| `loessSpan`, `quantileTau` | `0.3`, `0.95` | okno LOESS, kwantyl regresji kwantylowej |
| `evt.thresholdQuantile` | `0.95` | próg POT (kwantyl), ale nie niżej niż `mediana + evt.minSigmas · odporne sd` (domyślnie 3) |
| `evt.runLength` | `3` | dni bez przekroczenia, które kończą jedno zdarzenie |
| `evt.maxJumpFactor` | `3` | skok w symulacji najwyżej tyle razy większy od największego zaobserwowanego (ogranicza ekstrapolację) |
| `backtest` | `{ enabled: true, origins: 5, simulations: 300 }` | walidacja historyczna |
| `maxGapDays` | `7` | luki do tylu dni są uzupełniane |
| `cache` | `true` | historia z pamięci podręcznej - z InfluxDB tylko ostatnie dni ([niżej](#obciążenie-cpu-i-influxdb)) |
| `capacity`, `attentionProbability` | – | pojemność (liczba albo zapytanie) i próg „wymaga uwagi” |
| `details` | `3` | ile serii ma pełną analizę z wykresem |
| `seed` | stałe | ziarno losowania |

### Jak czytać wyniki i ograniczenia

- **P95 maksimum** to wartość, której największa zajętość w horyzoncie nie przekroczy z prawdopodobieństwem 95%,
  przy założeniu, że przyszłość zachowuje się jak historia: podobny trend, zmienność, skoki i zmiany tempa.
  Model nie przewidzi zdarzeń bez precedensu, np. nagłego podwojenia danych przez nowy system.
- Zaleca się **co najmniej 2–3 lata** historii; przy krótszej raport ostrzega. Walidacja wymaga co najmniej roku
  danych treningowych i okna testowego.
- **Pokrycie w walidacji** wyraźnie poniżej 95% (raport ostrzega przy < 60%) oznacza, że model zaniża ryzyko.
  Wtedy warto włączyć `trendFromLastChange`, zwiększyć `evt.maxJumpFactor` albo sprawdzić dane (EDA).
- **ξ (kształt ogona)**: > 0 to ciężki ogon (zdarzają się bardzo duże skoki), ≈ 0 to ogon wykładniczy, < 0 to skoki
  ograniczone z góry. ξ bliskie −1 oznacza skoki o zbliżonej wielkości.
- **Czas**: ok. 0,5–1 s na serię przy 2000 symulacjach i backteście. Przy setkach serii raport generuje się
  minuty (uruchamiaj z crona, np. raz w miesiącu); `simulations` i `backtest.origins` skracają czas.
- Przykład: `dev/reports/forecast-dev` na danych testowych 5 lat (pomiar `HF.STG_DAILY` w środowisku dev).

## Wykresy z blueprintu (bez pisania zapytań)

Schemat danych z `blueprints/<nazwa>.json`, z którego powstają dashboardy, może też wygenerować wykresy raportu.
Zapytania są takie same jak w panelach Grafany, a nowe LPAR-y i SG pojawiają się w raporcie same.

```jsonc
"charts": [
  { "id": "podsumowanie", "blueprint": "storage-space", "layout": "summary" },
  { "id": "lpar2", "title": "Szczegóły", "blueprint": "storage-space", "layout": "panel", "dashboards": ["LPAR2"] },
  { "id": "wg-lpar", "blueprint": "storage-space", "layout": "dashboard", "dashboards": ["LPAR*"], "panels": ["SG1", "SG2"] }
]
```

| `layout` | Wynik |
|---|---|
| `panel` (domyślnie) | wykres na każdy panel, tak jak w Grafanie (np. „LPAR2 / SG1”) |
| `dashboard` | jeden wykres na dashboard ze wszystkimi seriami jego paneli |
| `summary` | panel podsumowania każdego dashboardu (`summaryPanel`, np. % zajętości wszystkich SG), z progami i zakresem 0–100 |

`dashboards` i `panels` to wartości tagów (np. `LPAR1`, `SG2`), z wzorcami `*`. Panele i dashboardy bez danych
(jak przy provisioningu, `SERIES_INACTIVE_AFTER_HOURS`) są pomijane, chyba że `"includeInactive": true`. `title`
staje się przedrostkiem tytułów wygenerowanych wykresów. Pozostałe klucze wykresu (`timeRange`, `interval`,
`analyses`, `compare`, `attention`, `unit`…) dotyczą każdego wygenerowanego wykresu.

`{{CHART:id}}` wstawia wtedy wszystkie wygenerowane wykresy z nagłówkami i tabelami. Wszystkie są też w `{{CHARTS}}`.

## „Wymaga uwagi” i sekcje warunkowe

Wykres i ranking mogą mieć warunki sprawdzane dla każdej serii. Spełnione trafiają do ramki **Wymaga uwagi**
(`{{ATTENTION}}`) na początku raportu i do tematu maila (`{attention}`):

```jsonc
"attention": {
  "above": 1800,                                        // ostatnia wartość powyżej (jednostki danych)
  "below": 100,                                         // ostatnia wartość poniżej
  "growthPercent": 10,                                  // wzrost w okresie o więcej niż 10%
  "forecast": { "threshold": 2048, "within": "30d" }    // trend osiągnie próg w ciągu 30 dni
}
```

Przykładowe pozycje:

- `SG2 (LPAR1 - wszystkie SGN): ostatnia wartość 1,82 TB powyżej 1,76 TB`
- `LPAR2 / SG1 (Najszybciej rosnące storage groupy): wg trendu osiągnie 2 TB ok. 03.11.2026 (za 20 dni)`

**Sekcje warunkowe w szablonie:**

```html
{{#IF ATTENTION}}{{ATTENTION}}{{#ELSE}}<p>Wszystko w normie.</p>{{/IF}}
{{#UNLESS ATTENTION_COUNT}}<p>Brak pozycji wymagających uwagi.</p>{{/UNLESS}}
```

`{{#IF KLUCZ}}` pokazuje treść, gdy wartość jest niepusta (albo liczba różna od 0); `{{#UNLESS}}` działa odwrotnie.
Działa z każdym znacznikiem, np. `{{#IF RANKING:top-growth}}` albo `{{#IF NOTES:lpar1}}`. Bloki można zagnieżdżać.

**Raport alarmowy:** `"email": { "onlyIfAttention": true }` wysyła mail tylko wtedy, gdy coś wymaga uwagi
(pliki powstają zawsze). Taki raport można uruchamiać z crona codziennie: przyjdzie tylko wtedy, gdy jest powód.
Przykład:

```jsonc
"email": { "recipients": ["storage-team@firma.pl"], "subject": "[UWAGA] {title}{attention}", "onlyIfAttention": true }
```

## Zakresy dat

Zapis jest taki jak w polu czasu Grafany:

| Zapis | Znaczenie |
|---|---|
| `"24h"`, `"7d"`, `"1M"`, `"1y"` | ostatnie 24 godziny / 7 dni / miesiąc / rok, do teraz |
| `{ "from": "now-7d" }` | od 7 dni temu do teraz (`to` domyślnie `now`) |
| `{ "from": "now-7d/d", "to": "now-1d/d" }` | 7 pełnych dni, bez dzisiejszego |
| `{ "from": "now/d" }` | od północy dzisiaj |
| `{ "from": "now/w" }` | od początku bieżącego tygodnia (poniedziałek 00:00) |
| `{ "from": "now-1w/w", "to": "now-1w/w" }` | poprzedni tydzień kalendarzowy |
| `{ "from": "now/M" }` | od początku bieżącego miesiąca |
| `{ "from": "now-1M/M", "to": "now-1M/M" }` | **poprzedni miesiąc kalendarzowy** (np. 01.09 00:00 – 30.09 23:59) |
| `{ "from": "now-1Q/Q", "to": "now-1Q/Q" }` | **poprzedni kwartał kalendarzowy** (np. 01.07 00:00 – 30.09 23:59), niezależnie od dnia uruchomienia |
| `{ "from": "now/Q" }` | od początku bieżącego kwartału do teraz |
| `{ "from": "now-4Q/Q", "to": "now-1Q/Q" }` | cztery ostatnie pełne kwartały |
| `{ "from": "now-1y/y", "to": "now-1y/y" }` | poprzedni rok |
| `{ "from": "2026-09-01", "to": "2026-09-30" }` | daty bezwzględne; data bez godziny w `to` = do końca dnia |
| `{ "from": "2026-09-01 08:00", "to": "2026-09-01 16:00" }` | z godzinami |

Jednostki: `s` `m` `h` `d` `w` `M` (miesiąc) `Q` (kwartał kalendarzowy) `y`. Po `/` następuje zaokrąglenie: w `from` do początku okresu,
w `to` do jego końca. Godziny liczą się w strefie czasowej serwera (`TZ`).

Zakres raportu można nadpisać przy uruchomieniu (`--from/--to` w CLI, `from/to` w API). Nadpisanie obejmuje wtedy
**wszystkie** wykresy.

### Raport kwartalny

Gotowy raport: `reports/quarterly-storage` (kwartał rok do roku, kwartał do kwartału, trend z czterech kwartałów, ranking).
Kwartały są kalendarzowe (Q1 = styczeń–marzec). Zapytania i LPAR dopasuj do swoich danych.

```jsonc
"timeRange": { "from": "now-1Q/Q", "to": "now-1Q/Q" },
"compare": { "years": 2, "label": "{period}" },        // Q3 2026 z Q3 2025 i Q3 2024; kwartał wcześniej: "1Q"
"output": { "fileName": "{id}-{period}" },             // quarterly-storage-2026-Q3.pdf
"email": { "subject": "[RAPORT KWARTALNY] {title} - {period}" }
```

Kwartał archiwalny (albo dowolny raport za kwartał):

```bash
ga report run quarterly-storage --quarter 2026Q2 --no-email
```

`--quarter` zmienia tylko zakres raportu. Wykresy i rankingi z własnym `timeRange` (np. trend roczny) są liczone tak, jak przy
uruchomieniu zaraz po tym kwartale, więc trend nadal obejmuje rok. `--from/--to` nadpisuje zakres wszystkich wykresów.
Kwartał, który jeszcze trwa, kończy się w chwili uruchomienia. Prognozy (`forecasts`) są zawsze liczone od dziś.

## Pliki wynikowe (`output`)

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `formats` | `["html"]` | `"html"`, `"pdf"`, `"package"` (dowolne połączenie); `[]` = bez plików (np. tylko e-mail) |
| `directory` | `REPORTS_OUTPUT_PATH/{id}` | katalog; wzorzec `{id}` |
| `fileName` | `{id}-{date}` | nazwa bez rozszerzenia; wzorce `{id}`, `{date}` (2026-10-14), `{datetime}` (20261014-070000), `{period}` (okres raportu: `2026-Q3`, `2026-09`, `2026`, inne zakresy `2026-10-01_2026-11-25`) |
| `pdf.format` | `A4` | `A4`, `A3`, `Letter` |
| `pdf.landscape` | `false` | orientacja pozioma |

- **HTML** to jeden samodzielny plik: wykresy są w nim osadzone, więc można go przesłać dalej lub zarchiwizować
  bez dodatkowych plików.
- **PDF** to **wydruk gotowego raportu HTML** (ten sam plik: szablon, dane, `report.css` i CSS dołączony w szablonie)
  podzielony na strony A4 (`pdf.format`, `pdf.landscape`). Rysuje go aplikacja (moduł `canvas`, bez przeglądarki),
  więc każda zmiana szablonu albo CSS jest od razu i w HTML, i w PDF; fragment zakomentowany w szablonie
  (`<!-- … -->`) nie trafia do żadnego. Szczegóły: [PDF - wydruk HTML](#pdf---wydruk-html).
- **Paczka (`package`)** służy do pracy nad wyglądem: katalog `<fileName>/` obok plików HTML/PDF zawiera
  `index.html`, `css/` i `img/`. W `index.html` są klasy `ga-*` jak w szablonie i `<link>` do kopii plików CSS
  (`REPORT_CSS_PATH` i arkusze dołączone w szablonie), bez stylów wpisanych w elementy. Wykresy leżą w `img/`
  (`wykres-01.svg`…). Otwórz `index.html` w przeglądarce, zmieniaj HTML i CSS (np. w narzędziach deweloperskich)
  i odświeżaj stronę. Gotowe zmiany przenieś do plików źródłowych: ich ścieżki są w komentarzu w `<head>`.
  Paczka to tylko podgląd: raport i mail nadal powstają z szablonu i `report.css`. Każde uruchomienie nadpisuje
  paczkę o tej samej nazwie, więc przed edycją skopiuj ją albo użyj `--output` do innego katalogu.

  ```bash
  ga report run weekly-storage --format package --no-email --output /tmp/wyglad
  # -> /tmp/wyglad/weekly-storage-2026-11-03/index.html
  ```
- Pliki o tej samej nazwie są nadpisywane. Żeby trzymać historię, użyj `{date}`, `{datetime}` albo `{period}` w `fileName`. Z `{period}` ponowne
  wygenerowanie tego samego okresu zastępuje plik, a różne okresy nigdy się nie nadpisują.

## E-mail (`email`)

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `enabled` | `true` | czy `report run` wysyła mail (CLI: `--no-email` / `--email` zmieniają to jednorazowo) |
| `recipients` | `[]` | odbiorcy |
| `subject` | `[RAPORT] {title} - {date}` | temat; wzorce `{title}`, `{date}`, `{period}` (okres raportu: `Q3 2026`, `09.2026`, `2026` albo daty), `{attention}` (` – wymaga uwagi: 3` albo nic) |
| `attachPdf` | `true` | raport w PDF jako załącznik maila (PDF powstaje także wtedy, gdy nie ma go w `formats`); `false` - sam mail z wykresami w treści |
| `onlyIfAttention` | `false` | wyślij tylko, gdy są pozycje „wymaga uwagi” |

Wykresy w treści maila są obrazami osadzonymi w wiadomości, nie linkami. Wyświetlają się w Outlooku bez
„pobierania obrazów”.

## Szablon HTML

Szablon to zwykły HTML ze znacznikami w podwójnych klamrach:

| Znacznik | Wstawia |
|---|---|
| `{{REPORT_TITLE}}`, `{{REPORT_DESCRIPTION}}` | tytuł i opis z definicji |
| `{{GENERATED_AT}}` | datę wygenerowania |
| `{{PERIOD}}` | okres raportu: `Q3 2026`, `09.2026`, `2026`, a dla innych zakresów daty |
| `{{PERIOD_FROM}}`, `{{PERIOD_TO}}` | zakres raportu |
| `{{QUARTER}}` | kwartał, w którym kończy się zakres raportu, np. `Q4 2026` - zwykle bieżący (przy `--quarter 2026Q2` - `Q2 2026`); niezależny od długości zakresu (np. `90d`) |
| `{{CHART:id}}` | wykres |
| `{{TABLE:id}}` | tabelę serii: ostatnia, min, max, średnia (w jednostce wykresu) |
| `{{EVENTS:id}}` | tabelę wyjaśnień nagłych wzrostów i spadków; bez tego znacznika jest pod `{{TABLE:id}}` |
| `{{TITLE:id}}`, `{{PERIOD:id}}` | tytuł i zakres wykresu |
| `{{NOTES:id}}` | notatki analiz (np. tempo trendu, data osiągnięcia progu) |
| `{{CHARTS}}` | wszystkie wykresy po kolei (tytuł, zakres, wykres, notatki, tabela); najprostszy szablon |
| `{{RANKING:id}}`, `{{RANKINGS}}` | tabelę rankingu / wszystkie rankingi z nagłówkami |
| `{{FORECAST:id}}`, `{{FORECASTS}}` | prognozę (tabela zbiorcza, wykresy, wnioski, tabele) / wszystkie prognozy |
| `{{ATTENTION}}`, `{{ATTENTION_COUNT}}` | ramkę „Wymaga uwagi” (pusta, gdy nic) / liczbę pozycji |
| `{{TOC}}` | spis treści z odnośnikami: pozycje główne to nagłówki szablonu `<h2 class="ga-heading">`, podpozycje - tytuły wykresów, rankingów i prognoz (`ga-section-title`) za nimi; w PDF z numerami stron |
| `{{#IF X}}…{{#ELSE}}…{{/IF}}`, `{{#UNLESS X}}…{{/UNLESS}}` | sekcje warunkowe ([wyżej](#wymaga-uwagi-i-sekcje-warunkowe)) |

Przykłady: `reports/monthly-storage/template.html` (prosty, `{{CHARTS}}`) i `reports/weekly-storage/template.html`
(ręczne rozmieszczenie wykresów).

Ten sam szablon służy do maila, pliku HTML i PDF (wydruk HTML). Żeby dobrze wyglądał w Outlooku:

- układ z tabel (`<table>`) o stałej szerokości (960 px; wykres ma 910 px, tabele całą szerokość treści), bez `flex`/`grid`,
- wygląd w plikach CSS (niżej), czcionka `Arial, Helvetica, sans-serif`.

### Style CSS

Wygląd raportów jest w **`templates/report/report.css`** (`REPORT_CSS_PATH`), wspólnym dla wszystkich raportów:
nagłówek (`.ga-header`), treść (`.ga-content`), tabele (`.ga-table`, `.ga-th`, `.ga-td`, `.ga-text` - kolumna
tekstowa), ramka „Wymaga uwagi” (`.ga-attention-*`), notatki (`.ga-notes`), tytuły wykresów (`.ga-section-title`).
Fragmenty generowane przez aplikację (wykresy, tabele, prognozy) używają tych klas, a szablony - klas strony
(`.ga-bg`, `.ga-outer`, `.ga-container`, `.ga-header-title`…).

Tabele są wyśrodkowane, a ich szerokość ustawia `.ga-table { width }`. Klasy, którymi steruje się ich wyglądem:

| Klasa | Co to jest |
|---|---|
| `.ga-table` | cała tabela (szerokość, ramka; `width: 80%` też zostaje na środku) |
| `.ga-table-wide` | dodatkowo, gdy tabela ma co najmniej 8 kolumn (mniejsza czcionka) |
| `.ga-th`, `.ga-td`, `.ga-text` | komórki nagłówka i treści; `.ga-text` - kolumna tekstowa |
| `.ga-tr-alt` | co drugi wiersz |
| `.ga-group` | pierwszy wiersz grupy: bieżący okres w porównaniu z poprzednimi latami (te tabele nie mają `.ga-tr-alt`) |
| `.ga-events`, `.ga-desc` | tabela wyjaśnień wzrostów i spadków, kolumna wyjaśnienia |
| `.ga-sorted` | kolumna, według której ułożony jest ranking |
| `.ga-num` | liczba lub data (bez łamania wiersza) |
| `.ga-up`, `.ga-down` | zmiana ze znakiem `+` / `−` (wzrost / spadek) |
| `.ga-good`, `.ga-bad`, `.ga-muted` | `tak` / `NIE` / brak wartości (`–`, `brak danych`, `nie w horyzoncie`) |
| `.ga-subnotes`, `.ga-subnote` | podpunkty notatki pod wykresem (np. lista szczytów) |
| `.ga-toc`, `.ga-toc-box`, `.ga-toc-title`, `.ga-toc-list`, `.ga-toc-item`, `.ga-toc-link`, `.ga-toc-sublist`, `.ga-toc-subitem`, `.ga-toc-sublink` | spis treści (`{{TOC}}`) |

**PDF** używa tych samych stylów co HTML (po przepisaniu do `style="..."`), także CSS dołączonego w szablonie.

**Próbki elementów:** otwórz w przeglądarce `templates/report/samples/index.html`. Jest tam każdy element raportu
(także osobno, po jednym pliku HTML) z listą jego klas, a w `raport-caly.html` cały raport. Próbki wczytują prawdziwy
`report.css`: zmień plik, odśwież stronę, a zmiana od razu obowiązuje w raportach. `npm run samples`
(`tools/report-samples.ts`) odtwarza próbki tym samym kodem co raporty, bez Grafany i InfluxDB; pliki są nadpisywane.

Własne style raportu: plik CSS obok szablonu dołączony w `<head>`:

```html
<link rel="stylesheet" href="raport.css">
```

Jego reguły są stosowane po wspólnych, więc je nadpisują (np. `.ga-header { background-color: #37872D; }`).

**Jak to działa w poczcie:** przy generowaniu aplikacja wpisuje style z plików CSS w atrybuty `style="..."` elementów
(*CSS inlining*), a `background-color` i `width` komórek tabel także w `bgcolor` / `width`. Odbiorca nie potrzebuje
plików CSS, a Outlook, który pomija klasy i `<style>`, pokazuje raport tak samo jak inne programy. Obsługiwane
selektory: znacznik (`td`), klasa (`.ga-td`), `#id`, ich połączenia i potomek (`.ga-btn-small .ga-btn`). Reguły
`@media` zostają w `<style>` dla programów, które je obsługują. Wcześniejsze style wpisane w `style="..."` w szablonie
nadal działają i mają pierwszeństwo przed CSS. `report validate` zgłasza brakujący plik CSS.

`report validate` sprawdza, czy znaczniki `{{CHART:id}}`, `{{RANKING:id}}` i podobne wskazują istniejące elementy,
czy bloki `{{#IF}}` są domknięte, czy rankingi mają miejsce w szablonie i czy wskazane blueprinty istnieją.

### PDF - wydruk HTML

PDF powstaje z gotowego HTML raportu, jak wydruk z przeglądarki o szerokości 976 px (szablon 960 px + odstępy),
przeskalowany do szerokości strony. Kolejność, teksty, ramki, kolory i odstępy są jak w HTML; usunięty albo
zakomentowany fragment szablonu nie trafia do PDF, a bloki `{{#IF}}` działają tak samo.

- **Podział na strony:** granica strony nie przecina wiersza tekstu, wiersza tabeli ani wykresu; nagłówki (`h1`–`h6`,
  `ga-section-title`, `ga-section-period`, `ga-table-title`, `ga-forecast-series`) zostają z tym, co jest pod nimi;
  nagłówek tabeli (`<thead>`, np. tabele statystyk i prognoz) powtarza się na kolejnej stronie. Nową stronę wymusza
  `style="page-break-before: always"` (albo `page-break-after`), a `page-break-inside: avoid` trzyma blok w całości.
- **Spis treści** (`{{TOC}}`): pozycje dostają numery stron z kropkami (odnośniki `href="#…"` w elementach `ga-toc*`).
- **Wykresy** są rysowane wektorowo (ostre przy powiększeniu), w tym samym rozmiarze co obraz w HTML.
- **Obsługiwany HTML / CSS:** bloki i tabele (szerokości z `width` / `%` / atrybutów, `align`, `valign`, `bgcolor`,
  `colspan`, `rowspan`), `margin` / `padding` / `border` (solid, dashed, dotted), `background-color`, `color`, `font-*`,
  `line-height`, `text-align`, `vertical-align`, `white-space`, `text-decoration`, `text-transform`, listy `ul` / `ol`,
  obrazy z pliku lub `data:`. Pomijane: `float`, `position`, `flex` / `grid` (zwykłe bloki), `border-radius`, cienie,
  reguły z `<style>` (np. `@media`) - jak w Outlooku.
- Stopka: tytuł (`<title>`) i „strona X z Y”. Tekst jest zapisany znakami z osadzoną czcionką (mały plik, można go
  wyszukać i skopiować).

## Harmonogram (cron)

```cron
TZ=Europe/Warsaw
APP=/opt/grafana-automation
0 7 * * 1   cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run weekly-storage  >> logs/cron.log 2>&1
0 6 1 * *   cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run monthly-storage >> logs/cron.log 2>&1
30 6 1 1,4,7,10 *  cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run quarterly-storage >> logs/cron.log 2>&1
```

Zakres w definicji jest względny (`now-1M/M`), więc ten sam wpis co miesiąc daje raport za poprzedni miesiąc.

Raport alarmowy (`onlyIfAttention`) można uruchamiać częściej, np. codziennie:
`0 8 * * *  cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run storage-alarm >> logs/cron.log 2>&1`.

## Obciążenie CPU i InfluxDB

Raport z prognozą liczy dla każdej serii kilka modeli trendu i kilka tysięcy symulacji: ok. 0,25 s CPU na serię
(5 lat historii, domyślne opcje), czyli przy 300 storage groupach ok. 1-1,5 minuty jednego rdzenia. Wykresy
i rankingi to głównie zapytania do InfluxDB. Ograniczenia (zmienne w `.env`):

| Co | Jak | Ustawienie |
|---|---|---|
| **Historia prognoz** | pierwsze uruchomienie pobiera całą historię (np. 5 lat) i zapisuje ją w pliku; kolejne pobierają z InfluxDB tylko ostatnie 7 dni, a całość raz na 30 dni (poprawki danych, nowe / usunięte serie). Zmiana zapytania albo dłuższy `timeRange` = pobranie całości | `REPORT_CACHE_PATH`, `REPORT_CACHE_REFRESH_DAYS`, `REPORT_CACHE_FULL_REFRESH_DAYS`; w prognozie `"cache": false` wyłącza |
| **Zapytania do InfluxDB** | najwyżej N naraz, kolejne czekają; opcjonalnie odstęp między nimi | `INFLUXDB_MAX_CONCURRENT_QUERIES` (4), `INFLUXDB_QUERY_INTERVAL_MS` (0) |
| **CPU** | po każdym wykresie / serii prognozy przerwa proporcjonalna do zużytego CPU: `50` = średnio pół rdzenia (raport trwa ok. 2× dłużej) | `REPORT_CPU_LIMIT` (100) |
| **Priorytet** | `report run` z CLI działa z obniżonym priorytetem (`nice`) - inne procesy na serwerze mają pierwszeństwo | `REPORT_NICE` (10) |
| **Kilka raportów naraz** | serwer (API) generuje raporty po kolei, kolejne czekają | `REPORT_MAX_CONCURRENT` (1) |
| **Rozłożenie w czasie** | `report run <id> --jitter 30m` - start z losowym opóźnieniem 0-30 min | opcja CLI |

Jednorazowo bez ograniczeń (np. pilny raport ręcznie): `report run <id> --no-limits` (pełne CPU, zwykły priorytet,
zapytania bez kolejki), a `--no-cache` dodatkowo pobiera całą historię prognoz z InfluxDB z pominięciem pamięci podręcznej.

Przykład dla słabszego serwera i obciążonej bazy:

```bash
REPORT_CPU_LIMIT=50
INFLUXDB_MAX_CONCURRENT_QUERIES=2
INFLUXDB_QUERY_INTERVAL_MS=200
```

```cron
# raporty o różnych porach, ciężka prognoza w nocy, z losowym przesunięciem
0 2 * * 1   cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run storage-forecast --jitter 1h >> logs/cron.log 2>&1
0 7 * * 1   cd $APP && /usr/bin/node --env-file=.env dist/cli.js report run weekly-storage  --jitter 15m >> logs/cron.log 2>&1
```

Wskazówki:

- **Jedno zapytanie z `GROUP BY` zamiast wielu.** `... GROUP BY time($__interval), "LPAR", "SGN"` z aliasem
  `$tag_LPAR / $tag_SGN` to jedno zapytanie dla wszystkich SG zamiast setek osobnych.
- **Dane dzienne: `"interval": "1d"`.** Bez tego zakres 90 dni dzielony jest na ok. 500 punktów (kubełki co kilka godzin,
  w większości puste).
- **Mniej symulacji.** `simulations: 1000` zamiast 2000 skraca symulację o połowę; kwantyle P50/P95 zmieniają się
  nieznacznie. Najdroższy jest `trendModel: "auto"` z backtestem: stały model, np. `"theil-sen"`, jest ok. 1,5× szybszy.
- W logu każdego raportu: czas CPU i przerw (`obliczenia - CPU … ms, przerwy … ms`), tryb pobrania historii prognozy
  (`z pamięci podręcznej, z InfluxDB 8 dni`) i czas oczekiwania w kolejce.

## Problemy

| Objaw | Przyczyna / rozwiązanie |
|---|---|
| `Niepoprawny plik .../report.json: - titel: Unrecognized key(s)` | literówka w nazwie klucza; nieznane klucze są błędem |
| `Niepoprawne wyrażenie czasu` | zły zapis zakresu; patrz [Zakresy dat](#zakresy-dat) |
| na wykresie „Brak danych” | zapytanie nic nie zwróciło w tym zakresie; sprawdź je w Grafanie *Explore* na tym samym okresie |
| `[PDF] Moduł "canvas" jest niedostępny` | moduł natywny nie zainstalował się: `npm ci` (przy npm z `allowScripts`: `npm install-scripts approve canvas`) |
| `Raport ... nie ma odbiorców` | uzupełnij `email.recipients`, użyj `--recipients` albo `--no-email` |
| `Dashboard ... nie istnieje` (wykres `panel`) | zły `dashboardUid` (z adresu dashboardu: `/d/<uid>/...`) lub `panelId` |
| `blueprint nie dał żadnego panelu` (w logu) | filtry `dashboards` / `panels` nic nie wybrały albo wszystkie panele są nieaktywne; sprawdź `provision preview <nazwa>` |
| raport z `onlyIfAttention` nie przychodzi | w wyniku jest `emailSkipped`, czyli nic nie wymagało uwagi; to normalne |
