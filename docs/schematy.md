# Schematy danych (blueprinty)

Schemat (blueprint) to plik JSON w katalogu `blueprints/` (`BLUEPRINTS_PATH`), który opisuje, jak z pomiaru InfluxDB
powstają **dashboardy, panele, serie i reguły alertów** w Grafanie. Każdy rodzaj danych ma osobny plik, np.:

| Plik | Dane | Układ |
|---|---|---|
| `storage-space.json` | `HF.STG_SPACE` (tagi LPAR, SGN, MYTYPE) | dashboard na LPAR, panel na storage group, seria na MYTYPE |
| `system-memory.json` | `SYS.MEMORY` (tag SYSTEM, pola USED/CACHED/FREE) | jeden dashboard, panel na system, seria na pole |
| `influxdb_internal.json` | baza `_internal` InfluxDB (monitoring samego InfluxDB) | dashboard na serwer (`hostname`), 30 **stałych paneli** |
| `mf_hsm.json` | `MF.HSM.EVENT` i pozostałe `MF.HSM.*` (loader z MF/HSM_monitoring) | dashboard na system (`sysname`) z **szablonu** `templates/mf-hsm.json`: 32 panele (stat, tabele, state-timeline…) |
| `mf_lpar_backup_tape.json` | `MF.BKP.HSM`, `MF.BKP.RMM`, `MF.TAPE.CAPACITY`, `TAPE.CAPACITY.MF`, `MF.VTS.TAPE.DISTRIB` | dashboard na LPAR z HSM, RMM i VTS razem: 15 **stałych paneli** (VTS bez tagu LPAR - wszystkie klastry) |

Schematów może być dowolnie wiele. `provision apply --all` (np. z crona) synchronizuje wszystkie.

## Dodanie nowego schematu krok po kroku

```bash
ga provision measurements                     # 1. jakie pomiary są w InfluxDB
ga provision inspect CPU.BUSY                 # 2. tagi (ile wartości) i pola
ga provision init cpu --measurement CPU.BUSY  # 3. szkic blueprints/cpu.json
code blueprints/cpu.json                      # 4. popraw szkic (podpowiedzi w VS Code)
ga provision preview cpu                      # 5. co powstanie
ga provision apply cpu                        # 6. utworzenie w Grafanie
```

(`ga` to alias z [cli.md](cli.md#uruchamianie).)

Szkic z `init` zgaduje grupowanie po liczbie wartości tagów: najmniej wartości ma seria, potem dashboard, potem
panel. Zawsze go sprawdź i dodaj sekcję `alert`, jeśli schemat ma mieć alerty.

## Struktura pliku

```jsonc
{
  "$schema": "../schemas/blueprint.schema.json",     // podpowiedzi i walidacja w edytorze
  "description": "Zajętość storage groups",
  "measurement": "HF.STG_SPACE",
  "field": "VAL",                                     // albo "fields": ["USED", "CACHED"]
  "aggregation": "mean",                              // mean | max | min | last | sum
  "grouping": {
    "dashboardTag": "LPAR",                           // opcjonalny: bez niego jeden wspólny dashboard
    "panelTag": "SGN",                                // wymagany
    "seriesTag": "MYTYPE"                             // opcjonalny: seria na wartość tagu
  },
  "filters": { "LPAR": { "exclude": ["TEST*"] } },    // opcjonalne
  "dashboardTitle": "{dashboard} - {measurement}",
  "panelTitle": "{dashboard} / {panel}",
  "seriesAlias": "{panel} {series}",
  "unit": "decgbytes",
  "axisLabel": "Zajętość",
  "tags": ["auto-generated", "storage"],
  "alert": {
    "threshold": 90,
    "evaluator": "gt",
    "reducer": "last",
    "pendingPeriod": "5m",
    "ruleGroup": "storage-space",
    "severity": "warning"
  }
}
```

### Wszystkie klucze

| Klucz | Wymagany | Znaczenie |
|---|---|---|
| `measurement` | tak | pomiar InfluxDB |
| `field` / `fields` | jedno z nich | pole z wartością; **kilka pól bez `seriesTag`** daje osobną serię na każde pole |
| `aggregation` | – (`mean`) | funkcja agregacji w zapytaniach |
| `grouping.panelTag` | tak | tag, którego każda wartość daje osobny panel |
| `grouping.dashboardTag` | – | tag, którego każda wartość daje osobny dashboard; bez niego wszystkie panele trafiają na jeden dashboard |
| `grouping.seriesTag` | – | tag, którego każda wartość daje serię na panelu; alert jest wtedy wielowymiarowy (instancja na wartość) |
| `filters` | – | `{ "<tag>": { "include": [...], "exclude": [...] } }`; wzorce z `*`, np. `"PROD*"`, `"*_OLD"` |
| `database` | – | baza InfluxDB, gdy inna niż `INFLUXDB_DATABASE` |
| `datasourceUid` | – | źródło danych Grafany dla tej bazy, gdy inne niż `INFLUXDB_DATASOURCE_UID`; blueprinty MF (baza `mfmetrics`): `influxdb-mf`. Zmiana przełącza istniejące panele i reguły z `apply --update` |
| `folderUid` | – | folder Grafany, gdy inny niż `GRAFANA_FOLDER_UID` (UID z adresu folderu: `/dashboards/f/<uid>/...`); zmiana przenosi istniejące dashboardy z `--update` ([niżej](#zmiana-folderu)) |
| `dashboardTitle`, `panelTitle`, `seriesAlias` | – | wzorce: `{measurement}` `{dashboard}` `{panel}` `{series}` |
| `unit` | – | jednostka Grafany, np. `decgbytes` (wykresy w mailach przeliczają GB → TB → PB), `percent` |
| `axisLabel`, `tags` | – | opis osi Y, tagi dashboardu |
| `queries.panel`, `queries.alert` | – | własne szablony zapytań (niżej) |
| `panels` | – | **stałe panele**: ta sama lista paneli na każdym dashboardzie zamiast panelu na wartość `panelTag` ([niżej](#stałe-panele-panels)) |
| `dashboardTemplate` | – | **szablon dashboardu**: gotowy JSON Grafany (dowolne panele, zmienne, adnotacje), dashboard na każdą wartość `dashboardTag` ([niżej](#szablon-dashboardu-dashboardtemplate)) |
| `panelQueries` | – | **własna lista zapytań panelu** (z `refId`), także wyrażenia `$A / $B` ([niżej](#wyrażenia-i-własne-zapytania-w-panelach-panelqueries)) |
| `connectNulls` | – | Grafana *Connect null values* w panelach i podsumowaniu: `true` = *Always*, `false` = *Never*, `"1h"` = *Threshold* (łączy przerwy krótsze niż 1 h). Bez klucza ustawienie w Grafanie się nie zmienia. Istniejące panele zmienia `provision apply --update`. Wykresy w mailach i raportach zawsze łączą linię nad pustymi kubełkami |
| `minInterval` | – | Grafana *Min interval* paneli i podsumowania, np. `"1d"` przy danych dziennych ([niżej](#dane-aktualizowane-rzadko-np-raz-dziennie)) |
| `dashboard` | – | `{ "refresh": "", "timeFrom": "now-30d" }`: odświeżanie dashboardów (`""` = wyłączone, domyślnie `5m`) i domyślny zakres czasu |
| `layout` | – | układ paneli: `{ "panelsPerRow": 3, "panelHeight": 8 }` ([niżej](#układ-paneli-layout)) |
| `extraQueries` | – | dodatkowe zapytania w każdym panelu, np. linia progu ([niżej](#dodatkowe-zapytania-w-panelu-extraqueries)) |
| `inactiveAfterHours` | – | próg nieaktywności dla tego schematu (domyślnie `SERIES_INACTIVE_AFTER_HOURS`); `0` – bez sprawdzania aktywności ([niżej](#nieaktywne-serie)) |
| `summaryPanel` | – | panel podsumowania na górze każdego dashboardu (niżej) |
| `alert` | – | reguła alertu dla każdego panelu (niżej); przy `dashboardTemplate` – reguła na dashboard powiązana z panelem szablonu |

### Szablon dashboardu (`dashboardTemplate`)

Gdy dashboard ma panele, których blueprint nie generuje (stat, tabele z transformacjami, state-timeline, kilka osi,
adnotacje, zmienne), blueprint może wskazać **gotowy JSON dashboardu**. Aplikacja tworzy z niego dashboard dla
każdej wartości `dashboardTag` znalezionej w danych. Nowy system w danych oznacza nowy dashboard, bez generowania
i importu plików.

```json
{
  "measurement": "MF.HSM.EVENT",
  "field": "events",
  "grouping": { "dashboardTag": "sysname" },
  "dashboardTemplate": "templates/mf-hsm.json",
  "folderUid": "mf-hsm",
  "inactiveAfterHours": 720
}
```

- **Szablon** to JSON dashboardu Grafany (ścieżka względem pliku blueprintu; `blueprints/templates/` trafia do bundle).
  W tekstach można użyć znaczników `{dashboard}`, `{dashboard:lower}` i `{dashboard:upper}`. `uid` musi zawierać
  `{dashboard}`, np. `"mf-hsm-{dashboard:lower}"`.
- **Źródło danych:** zmienne typu `datasource` (np. `${ds}`) dostają źródło danych blueprintu
  (`datasourceUid` albo `INFLUXDB_DATASOURCE_UID`). Nie trzeba go wybierać po imporcie.
- **Tagi:** tagi szablonu, `tags` blueprintu i `blueprint:<nazwa>`. Ustawienia `dashboard` (`refresh`, `timeFrom`)
  nadpisują te z szablonu.
- **`plan` / `apply`:** nowy dashboard powstaje od razu. Różnice względem szablonu (zmiana szablonu albo ręczna
  edycja w Grafanie) plan pokazuje per panel i pole, a `--update` nadpisuje dashboard szablonem. Zmiany wyglądu rób
  więc w szablonie (albo w jego generatorze), nie w Grafanie. Normalizację Grafany (usunięte `null` i puste listy,
  dodane pola domyślne, nowszy `schemaVersion`) plan pomija.
- **Aktywność:** system bez danych dłużej niż `inactiveAfterHours` nie dostaje dashboardu, a istniejący jest
  usuwany z `--prune`. Zmiana `folderUid` przenosi dashboardy z `--update`.
- **Przejęcie:** dashboard o tym samym UID bez tagu `blueprint:<nazwa>` (np. zaimportowany wcześniej ręcznie)
  nie jest ruszany. Plan pokazuje różnice, a przejęcie (nadpisanie szablonem i przeniesienie) wymaga
  `apply --adopt --update`. `remove` usuwa tylko dashboardy z tagiem blueprintu.
- **Alert** (od 2026-11-13): jedna reguła na dashboard (wartość `dashboardTag`), powiązana z panelem szablonu
  `alert.panelTitle` (adnotacje `__dashboardUid__` / `__panelId__` – mail z wykresem tego panelu). Panele szablonu
  mają własne zapytania, więc alert też musi mieć własne: `alert.queries` albo `queries.alert`; `{where}` to warunek
  `dashboardTag` i filtry. Wiele instancji (np. na zadanie) daje `GROUP BY` w zapytaniu. Nowa reguła powstaje razem
  z nowym dashboardem; dla istniejącego dashboardu i przy zmianach blueprintu – z `--update`. Dashboard bez danych:
  reguła jest pauzowana, a `--prune` / `remove` usuwają ją razem z dashboardem. Dashboard spoza blueprintu – reguła
  dopiero po `--adopt --update`. Przykład (`mf_hsm`):

  ```json
  "alert": {
    "panelTitle": "Task completion check - level per task",
    "queries": [{ "refId": "A", "query": "SELECT last(\"level_num\") FROM \"MF.HSM.TASK_CHECK\" WHERE {where} AND $timeFilter GROUP BY \"task\", \"host_id\"" }],
    "reducer": "last", "threshold": 0, "lookbackSeconds": 93600, "pendingPeriod": "0s",
    "noDataState": "OK", "ruleGroup": "mf-hsm-{dashboard}"
  }
  ```
- **Wykres w mailu:** zmienne dashboardu (`$sysname`, `$host_id`, `${ds}`…) są podstawiane bieżącymi wartościami
  z dashboardu (stała – wartość, „All” – `.*`, kilka wartości – `(a|b)`), także w podglądzie wykresu i raportach
  ze źródłem `panel`.
- **Ograniczenia:** nie łączy się z `panels`, `panelQueries`, `extraQueries`, `summaryPanel` ani `layout`. Raporty z `"blueprint"` nie mają z takiego blueprintu
  wykresów: zapytania szablonu zawierają zmienne Grafany. W raportach użyj własnych zapytań (`queries`).
  `grouping.panelTag` nie jest potrzebny.

### Stałe panele (`panels`)

Zwykle panel powstaje dla każdej wartości `panelTag` (np. dla każdego SG). Do dashboardów typu „monitoring serwera”,
gdzie panele to tematy (pamięć, zapisy, zapytania…), służy lista **`panels`**: każdy dashboard (wartość
`dashboardTag`) dostaje te same panele z własnymi zapytaniami.

```json
"measurement": "runtime",
"database": "_internal",
"field": "HeapAlloc",
"grouping": { "dashboardTag": "hostname", "panelTag": "hostname" },
"panels": [
  { "title": "Serwer · pamięć sterty", "unit": "bytes", "min": 0, "queries": [
      { "refId": "A", "alias": "HeapAlloc", "query": "SELECT max(\"HeapAlloc\") FROM \"_internal\"..\"runtime\" WHERE \"hostname\" = '{dashboard}' AND $timeFilter GROUP BY time($__interval) fill(none)" } ] },
  { "title": "HTTP · czas odpowiedzi", "unit": "ms", "queries": [
      { "refId": "A", "query": "SELECT non_negative_derivative(max(\"queryReqDurationNs\"), 1s) FROM ...", "hidden": true },
      { "refId": "B", "query": "SELECT non_negative_derivative(max(\"queryReq\"), 1s) FROM ...", "hidden": true },
      { "refId": "C", "alias": "Średnio /query", "expression": "$A / $B / 1000000" } ] }
]
```

- `title` (wzorce `{dashboard}`, `{measurement}`), `unit`, `axisLabel`, `min`, `max`, `thresholds` (linie progów,
  np. `[{ "value": 80, "color": "orange" }, { "value": 90, "color": "red" }]`), `queries` jak w `panelQueries`:
  zapytania mogą czytać **dowolne pomiary** (np. `"_internal".."httpd"`), są też wyrażenia, progi, `hidden`.
- Jedno zapytanie może dać serię na wartość tagu (`GROUP BY time($__interval), "VTSCLUSTER"`, alias `$tag_VTSCLUSTER`).
  Wyrażenie łączy wtedy serie o tych samych tagach (`$A / ($A + $B) * 100` liczy się osobno dla każdego klastra),
  a jego alias też może mieć `$tag_X`. W Grafanie trafia on do nazwy serii jako `${__field.labels.X}`.
- `measurement`, `field` i `grouping` wyznaczają dashboardy i ich aktywność (seria bez danych → dashboard nieaktywny).
  `panelTag` jest wymagany. Przy stałych panelach może to być ten sam tag co `dashboardTag`.
- Panele są dopasowywane po tytule: `plan`, `--update`, `--prune`, `remove` i raporty z blueprintu działają jak zwykle.
- Nie łączy się z `panelQueries`, `extraQueries`, `summaryPanel` ani `alert`.

**Przeskalowanie liczników.** Pomiary typu `_internal` mają liczniki narastające od startu serwera. Tempo na sekundę
daje `non_negative_derivative(max("pole"), 1s)` (jednostka np. `ops`, `reqps`, `Bps`). Czasy w nanosekundach zamienia
się wyrażeniem (`$A / $B / 1000000` → ms), a wartości per shard sumuje podzapytaniem na bazę danych:
`SELECT sum("v") FROM (SELECT last("diskBytes") AS "v" FROM ... GROUP BY time($__interval), "database", "id") ... GROUP BY time($__interval), "database"`.
Wykresy w mailach i raportach skalują `bytes`/`Bps` (B → KB → MB → GB → TB) i dopisują `ms`, `op/s`, `req/s`.

### Sekcja `alert`

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `threshold` | – (wymagany) | próg |
| `evaluator` | `gt` | `gt` alert powyżej progu, `lt` poniżej |
| `reducer` | `last` | jak zredukować serię do jednej wartości: `last`, `mean`, `max`, `min`, `sum`, `count` |
| `field` | pierwsze pole | pole, na którym działa alert |
| `pendingPeriod` | `5m` | jak długo warunek musi trwać, zanim alert się odpali |
| `noDataState` | `NoData` | stan reguły przy braku danych: `NoData`, `Alerting`, `OK`. `OK`, gdy brak danych jest normalny (np. zapytanie zwraca tylko problemy) |
| `execErrState` | `Error` | stan reguły przy błędzie zapytania: `Error`, `Alerting`, `OK` |
| `panelTitle` | – | tylko z `dashboardTemplate` (wymagany): panel szablonu, z którym reguła jest powiązana ([wyżej](#szablon-dashboardu-dashboardtemplate)) |
| `lookbackSeconds` | `3600` | zakres danych, które ocenia reguła |
| `interval` | `5m` | agregacja w zapytaniu alertu |
| `ruleGroup` | – (wymagany) | grupa reguł w Grafanie; wzorce `{dashboard}`, `{measurement}`, np. `"mf-storage-{dashboard}"` daje grupę na każdy LPAR ([dlaczego](#dużo-reguł-alertów-obciążenie-influxdb)) |
| `severity` | `warning` | etykieta `severity`, widoczna w tytule reguły i mailu (`[WARNING] ...`) |
| `labels` | `{}` | dodatkowe etykiety (np. do routingu w politykach powiadomień Grafany) |
| `receiver` | – | **contact point** Grafany, do którego reguły wysyłają powiadomienia (z pominięciem polityki powiadomień); domyślnie decyduje polityka |
| `notification` | – | ustawienia powiadomień dla `receiver`: `groupBy` (np. `["alertname"]`), `groupWait`, `groupInterval`, `repeatInterval` (np. `"12h"`), `muteTimeIntervals` (nazwy *mute timings*) |
| `evaluationInterval` | – (Grafana: `1m` dla nowej grupy) | **jak często Grafana sprawdza reguły**, np. `"30s"`, `"1m"`, `"5m"`; wielokrotność 10 s |
| `scope` | `panel` | `panel` daje regułę na każdy panel; **`dashboard` daje jedną regułę wielowymiarową na dashboard** (instancja alertu na każdy panel, [niżej](#jedna-reguła-wielowymiarowa-na-dashboard-scope-dashboard)) |
| `queries`, `conditionRefId` | – | **własne węzły reguły**: kilka zapytań i wyrażeń ([niżej](#wyrażenia-i-własne-zapytania-w-regułach-alertów)) |
| `showOnChart` | tak, chyba że jest `queries.alert` / `alert.queries` | linia progu i moment przekroczenia na wykresie w mailu (wyłącz, gdy alert liczy co innego niż panel) |
| `unit` | – | **jednostka wartości alertu w mailu**, gdy inna niż panelu, np. `"percent"` przy alercie na USED.PER i panelu w GB (zamiast „93,5 GB” jest „93,5%”). Bez niej: jednostka panelu, gdy alert liczy to co panel; przy własnym zapytaniu alertu (`queries.alert`, `alert.queries`) sama liczba. Istniejące reguły zmienia `provision apply --update` |

**Interwał ewaluacji** w Grafanie dotyczy całej grupy reguł (folder + `ruleGroup`), a nie pojedynczej reguły.
Nowa grupa (utworzona przez `apply`) dostaje go od razu, a zmiana istniejącej wymaga `apply --update` (plan pokazuje
`interwał ewaluacji grupy reguł: 1m -> 30s`). Grafana wymaga, żeby `pendingPeriod` był wielokrotnością interwału,
co aplikacja sprawdza przy wczytaniu blueprintu. Interwał można też zmienić przez API:
`PUT /api/alert-rules/groups/<folderUid>/<grupa>` z treścią `{"interval": "30s"}`.

**Contact point:** nazwa musi istnieć w Grafanie (*Alerting → Contact points*). Przykład:

```json
"alert": {
  "threshold": 0.9,
  "ruleGroup": "mf-storage",
  "receiver": "storage-team",
  "notification": { "groupBy": ["alertname", "grafana_folder"], "repeatInterval": "12h" },
  "evaluationInterval": "1m"
}
```

### Jedna reguła wielowymiarowa na dashboard (`scope: "dashboard"`)

```json
"queries": {
  "alert": "SELECT mean(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = '{dashboard}' AND \"MTYPE\" = 'USED.PER' AND $timeFilter GROUP BY time({interval}), \"SGN\" fill(none)"
},
"alert": { "scope": "dashboard", "threshold": 90, "ruleGroup": "mf-storage-{dashboard}", ... }
```

Zamiast reguły na każdy panel (np. 316 reguł na wszystkie SG) powstaje **jedna reguła na dashboard (LPAR)**.
Jej zapytanie ma `GROUP BY` tagu panelu (`SGN`), więc Grafana tworzy osobną **instancję alertu na każdy SG**:
alert odpala się i rozwiązuje osobno dla każdego SG, a wyciszyć można pojedynczy SG (przycisk *Wycisz* przy
instancji) albo całą regułę.

- **Zapytanie:** bez własnego `queries.alert` / `alert.queries` aplikacja generuje
  `SELECT agregacja(pole) ... WHERE <dashboard i filtry> GROUP BY time(interval), "<panelTag>"[, "<seriesTag>"]`.
  We własnych zapytaniach `{where}` nie zawiera warunku panelu, a `{panel}` jest pusty. `GROUP BY` tagu panelu trzeba
  wtedy dopisać samemu.
- **Mail:** instancje są dzielone według etykiety panelu. Każdy SG z alertem dostaje sekcję zatytułowaną jak panel
  (`[WARNING] LPAR1 / SG2`) i wykres swojego panelu. Panel jest dobierany po tytule (`panelTitle` z
  `{panel}` = wartość etykiety).
- **Nieaktywne SG** nie zwracają serii, więc nie dają instancji ani alertów „brak danych”. Dashboard bez danych ma
  regułę zapauzowaną.
- **Przejście z reguł paneli:** `provision plan <nazwa> --update` pokazuje utworzenie reguły dashboardu i usunięcie
  reguł paneli, a `apply --update` je wykonuje. Najpierw tworzy nową regułę, a dopiero potem usuwa stare. Powrót do
  `"scope": "panel"` działa tak samo w drugą stronę.
- W Grafanie reguła ma adnotacje `automation_panel_label`, `automation_panel_title` i `automation_dashboard_uid`.
  Grafana nie przyjmuje `__dashboardUid__` bez `__panelId__`.

### Dużo reguł alertów: obciążenie InfluxDB

Najskuteczniejsze jest **`"scope": "dashboard"`** (wyżej): z setek reguł robi się tyle, ile jest dashboardów, a
z setek zapytań kilkadziesiąt razy mniej. Pozostałe sposoby uzupełniają to rozwiązanie.

Grafana ewaluuje **wszystkie reguły jednej grupy w tej samej chwili**, a w czasie rozkłada tylko całe grupy.
Kilkaset reguł w jednej grupie to więc co interwał jeden skok setek zapytań do InfluxDB. Przy regule z
wyrażeniem `A, B → C` każda reguła wysyła 2 zapytania. Co pomaga, od najprostszego:

1. **Grupa na dashboard**: `"ruleGroup": "mf-storage-{dashboard}"`. Grafana przydziela grupom różne chwile
   w obrębie interwału, w szczelinach co 10 s: przy `1m` jest 6 szczelin, przy `5m` 30. `provision apply --update`
   przenosi istniejące reguły do nowych grup i ustawia im `evaluationInterval`. Stare, puste grupy Grafana
   usuwa sama.
2. **Dłuższy interwał i krótszy zakres danych**: `"evaluationInterval": "5m"`, `"lookbackSeconds": 1800`.
   Zajętość storage zmienia się wolno, więc ewaluacja co minutę z godziną danych to wielokrotnie więcej pracy
   niż potrzeba. `lookbackSeconds` musi obejmować co najmniej kilka punktów danych. `pendingPeriod` musi być
   wielokrotnością interwału.
3. **Rozłożenie reguł wewnątrz grupy** (ustawienie Grafany, wymaga restartu). W `grafana.ini`:
   ```ini
   [feature_toggles]
   enable = jitterAlertRulesWithinGroups
   ```
   albo zmienna `GF_FEATURE_TOGGLES_ENABLE=jitterAlertRulesWithinGroups`. Każda reguła dostaje wtedy własną chwilę
   w interwale (sprawdzone na Grafanie 12.3.1).
4. **Mniej zapytań na regułę**: jeśli w danych jest gotowa seria procentowa (np. `USED.PER`), alert na niej
   (jedno zapytanie) zamiast `$A / $B` (dwa zapytania) zmniejsza liczbę zapytań o połowę.

Przy 316 regułach, grupach per LPAR, `5m` i fladze z punktu 3 obciążenie rozkłada się na ok. 30 chwil
w ciągu 5 minut, czyli ok. 10 reguł naraz zamiast 316.

### Dane aktualizowane rzadko (np. raz dziennie)

Ustawienia domyślne zakładają dane zbierane co kilka minut. Przy danych dziennych większość zapytań jest zbędna:

```json
"minInterval": "1d",
"dashboard": { "refresh": "", "timeFrom": "now-30d" },
"queries": {
  "alert": "SELECT last(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = '{dashboard}' AND \"MTYPE\" = 'USED.PER' AND $timeFilter GROUP BY \"SGN\""
},
"alert": { "scope": "dashboard", "evaluationInterval": "1h", "lookbackSeconds": 172800, "pendingPeriod": "0s", ... }
```

| Ustawienie | Domyślnie | Przy danych dziennych | Efekt |
|---|---|---|---|
| `dashboard.refresh` | `5m` | `""` (wyłączone) albo `"1h"` | otwarty dashboard nie odpytuje bazy co 5 minut |
| `minInterval` | automatyczny (7 dni / 500 ≈ 20 min) | `"1d"` | panel pobiera 1 punkt na dzień zamiast setek pustych kubełków; przy długich zakresach Grafana i tak zwiększa interwał |
| zapytanie alertu | `mean(...) GROUP BY time(5m)` | `last(...) GROUP BY "SGN"` (bez `time`) | jedna wartość na SG zamiast serii kubełków |
| `lookbackSeconds` | `3600` | `172800` (2 doby) | zawsze obejmuje ostatni dzienny pomiar |
| `evaluationInterval` | `1m` | `"1h"` | 24 ewaluacje na dobę zamiast 1440 |
| `pendingPeriod` | `5m` | `"0s"` | przy jednym punkcie dziennie czekanie niczego nie potwierdza; musi być wielokrotnością `evaluationInterval` |

Sprawdzone na Grafanie 12.3.1: reguła z `last() ... GROUP BY "SGN"` ewaluuje się w kilka ms i daje osobną instancję
na każdy SG (odpala tylko ten powyżej progu). Pierwsza ewaluacja po zmianie interwału na `1h` może nastąpić dopiero
w ciągu godziny, bo Grafana rozkłada grupy w czasie. Istniejące dashboardy, panele i reguły zmienia
`provision apply <nazwa> --update`. Wykresy w mailach i raportach z blueprintu też korzystają z `minInterval` paneli.

### Wyrażenia i własne zapytania w panelach (`panelQueries`)

`panelQueries` to lista zapytań każdego panelu, która **zastępuje** serie generowane z `grouping.seriesTag` / pól.
Każde zapytanie ma `refId` i albo `query` (InfluxQL), albo `expression`, czyli wyrażenie Grafany
(*Server Side Expression „Math”*) liczone z innych zapytań panelu:

```json
"panelQueries": [
  { "refId": "A", "alias": "USED.GB",  "query": "SELECT mean(\"VAL\") FROM \"MF.STG.SPACE\" WHERE {where} AND \"MTYPE\" = 'USED.GB' AND $timeFilter GROUP BY time($__interval) fill(null)" },
  { "refId": "B", "alias": "TOTAL.GB", "query": "SELECT mean(\"VAL\") FROM \"MF.STG.SPACE\" WHERE {where} AND \"MTYPE\" = 'TOTAL.GB' AND $timeFilter GROUP BY time($__interval) fill(null)" },
  { "refId": "C", "alias": "Zajętość", "expression": "$A / $B", "unit": "percentunit" }
]
```

| Klucz | Znaczenie |
|---|---|
| `refId` | identyfikator; wyrażenia odwołują się do niego: `$A`, `${A}` |
| `query` / `expression` / `threshold` | InfluxQL (znaczniki jak w `queries`) **albo** wyrażenie *Math*: `+ - * /`, nawiasy, liczby, np. `$A / $B`, `($A - $B) / 1024`, `$A / $B * 100` **albo** wyrażenie *Threshold* (niżej) |
| `alias` | nazwa serii w legendzie (dla wyrażenia to *display name* w Grafanie) |
| `unit` | jednostka serii, gdy inna niż panelu: seria idzie na **prawą oś Y** (np. `percentunit` = ułamek 0–1 pokazany jako %) |
| `hidden` | ukryte (w Grafanie ikona oka, `hide`): liczone, ale nierysowane. Działa dla zapytania (`query`), wyrażenia (`expression`) i progu (`threshold`), np. ukryte składniki `$A` i `$B` przy widocznym `$A / $B`. Wyrażenia mogą korzystać z ukrytych zapytań. Zmianę w istniejących panelach, także odkrycie (`false` albo usunięcie klucza), wprowadza `provision apply --update` |
| `color`, `dashed` | kolor i linia przerywana |

**Wyrażenie Threshold** odpowiada w Grafanie *Expression → Threshold* („Input B is above 90”). Dla każdego punktu
daje 1, gdy warunek jest spełniony, i 0, gdy nie:

```json
{ "refId": "D", "alias": "Powyżej 90%", "threshold": { "input": "B", "evaluator": "gt", "value": 90 }, "unit": "bool" }
```

| `evaluator` | W Grafanie | Parametr |
|---|---|---|
| `gt` | *Is above* | `"value": 90` |
| `lt` | *Is below* | `"value": 10` |
| `within_range` | *Is within range* | `"range": [80, 95]` |
| `outside_range` | *Is outside range* | `"range": [5, 95]` |

`"unit": "bool"` umieszcza serię 0/1 na osobnej osi. Na wykresach w mailach i raportach jest liczona tak samo jak
w Grafanie i trafia na prawą oś.

Wyrażenia mogą być też w `extraQueries` (np. `{ "alias": "Wolne", "expression": "$B - $A" }`). Wykresy w mailach
i raportach liczą wyrażenia tak samo jak Grafana (punkt po punkcie, dla wspólnych chwil serii; serie z
`GROUP BY` tagu łączone po tagach) i rysują serie z inną jednostką na prawej osi.

### Wyrażenia i własne zapytania w regułach alertów

Zamiast jednego zapytania reguła może mieć kilka węzłów, a warunek (reducer + próg) jest liczony z wybranego:

```json
"alert": {
  "threshold": 0.9,
  "reducer": "last",
  "ruleGroup": "mf-storage",
  "queries": [
    { "refId": "A", "query": "SELECT mean(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = '{dashboard}' AND \"SGN\" = '{panel}' AND \"MTYPE\" = 'USED.GB' AND $timeFilter GROUP BY time({interval}) fill(none)" },
    { "refId": "B", "query": "SELECT mean(\"VAL\") FROM \"MF.STG.SPACE\" WHERE \"LPAR\" = '{dashboard}' AND \"SGN\" = '{panel}' AND \"MTYPE\" = 'TOTAL.GB' AND $timeFilter GROUP BY time({interval}) fill(none)" },
    { "refId": "C", "expression": "$A / $B" }
  ],
  "conditionRefId": "C"
}
```

W Grafanie powstaje reguła `A`, `B` (InfluxDB) → `C` (*Math* `$A / $B`) → `D` (*Reduce* `last`) → `E` (*Threshold* `> 0.9`).
Mail z alertem pokazuje wartość z `D`, czyli np. `0,93`. Znaczniki w zapytaniach: `{dashboard}`, `{panel}`, `{where}`,
`{interval}` (`alert.interval`). Zapytania alertu używają `fill(none)`, żeby puste kubełki nie dawały „brak danych”.
Gdy próg nie jest w jednostce wykresu panelu, ustaw `"showOnChart": false`. Przy `alert.queries` to ustawienie
jest domyślne.

Przez API regułę z węzłami tworzy `POST /api/dashboards/<uid>/panels/<id>/alert-rules` z `"nodes": [...]` albo
`"nodesFromPanel": true`. Ta druga opcja bierze wszystkie zapytania panelu razem z wyrażeniami.

### Panel podsumowania (`summaryPanel`)

Panel na całą szerokość **na samej górze każdego dashboardu**, z jedną serią na każdą wartość `panelTag`,
np. procent zajętości wszystkich SG danego LPAR, z liniami progów:

```json
"filters": { "MYTYPE": { "exclude": ["3"] } },
"summaryPanel": {
  "title": "{dashboard} - zajętość SG [%]",
  "filter": { "MYTYPE": "3" },
  "unit": "percent",
  "min": 0, "max": 100,
  "thresholds": [ { "value": 80, "color": "orange" }, { "value": 90, "color": "red" } ],
  "height": 9
}
```

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `title` | `{dashboard} - zajętość [%]` | tytuł; wzorce `{measurement}` `{dashboard}` |
| `filter` | `{}` | warunki tagów wybierające serie podsumowania, np. `{ "MYTYPE": "3" }` (seria z gotowym procentem) |
| `field`, `aggregation` | jak w blueprincie | pole i agregacja |
| `query` | generowane | własne zapytanie; `{where}` = warunki dashboardu i `filter`; musi mieć `GROUP BY time($__interval), "<panelTag>"` |
| `alias` | `$tag_<panelTag>` | nazwa serii w legendzie (np. nazwa SG) |
| `unit`, `min`, `max` | `percent`, `0`, `100` | jednostka i zakres osi Y |
| `thresholds` | 80 pomarańczowy, 90 czerwony | linie progów (w Grafanie i na wykresach w mailach/raportach) |
| `height` | `9` | wysokość panelu w siatce Grafany |

- Serię z procentem warto wykluczyć z paneli poszczególnych SG (`filters`), żeby nie mieszać procentów z GB
  na jednym wykresie. Filtr podsumowania (`filter`) ma pierwszeństwo przed tym wykluczeniem.
- `provision apply` dodaje panel także do **istniejących** dashboardów: wstawia go na górę i przesuwa pozostałe
  panele w dół. Robi to raz (dopasowanie po tytule).
- Panel podsumowania nie ma reguły alertu; alerty są na panelach poszczególnych SG.
- W `blueprints/storage-space.json` przyjęto **`MYTYPE=3`** jako serię z procentem. Jeśli w danych jest inny
  numer, popraw `summaryPanel.filter` i `filters.MYTYPE`.

### Własne zapytania

Domyślnie aplikacja generuje `SELECT <aggregation>("<pole>") FROM "<measurement>" WHERE <tagi> AND $timeFilter ...`.
Gdy potrzeba czegoś innego, np. procentu z dwóch pól, można podać szablon:

```json
"queries": {
  "alert": "SELECT mean(\"USED\") / (mean(\"USED\") + mean(\"FREE\")) * 100 FROM \"SYS.MEMORY\" WHERE {where} AND $timeFilter GROUP BY time({interval}) fill(none)"
}
```

Znaczniki: `{where}` (gotowe, bezpiecznie escapowane warunki tagów dashboardu, panelu i serii), `{measurement}`,
`{field}`, `{aggregation}`, `{dashboard}`, `{panel}`, `{series}`, `{interval}`. Szablon panelu musi zawierać
`$timeFilter` i `GROUP BY time($__interval)`, a szablon alertu powinien kończyć się `fill(none)`.

### Układ paneli (`layout`)

```json
"layout": { "panelsPerRow": 3, "panelHeight": 8 }
```

Panel podsumowania (`summaryPanel`) jest zawsze na całą szerokość na samej górze, a jego wysokość ustawia
`summaryPanel.height`. Pod nim są panele po `panelsPerRow` w wierszu, w kolejności nazw (SG1, SG2, SG3…).

| Klucz | Domyślnie | Znaczenie |
|---|---|---|
| `panelsPerRow` | `2` | paneli w wierszu: 1, 2, 3, 4, 6, 8 lub 12 (siatka Grafany ma 24 kolumny; 3 w wierszu = szerokość 8) |
| `panelHeight` | `8` | wysokość panelu w jednostkach siatki (1 ≈ 30 px) |

- Nowe dashboardy powstają od razu w tym układzie, a nowe panele w istniejących dashboardach trafiają na pierwsze
  wolne miejsce.
- **Istniejące dashboardy** są przestawiane przy `provision apply <nazwa> --update`. Plan pokazuje akcję
  `układ paneli` z pozycjami „przed → po”. Panele dodane ręcznie trafiają pod wygenerowane, z zachowaniem
  wzajemnego układu.
- Dashboard z wierszami Grafany (*rows*) nie jest przestawiany.
- Bez `layout` aplikacja nie zmienia układu istniejących dashboardów, a nowe panele dokłada po 2 w wierszu.

### Dodatkowe zapytania w panelu (`extraQueries`)

Do każdego panelu, po seriach, można dołożyć własne zapytania. Typowe użycie to **próg jako osobna seria**, liczony
z danych danego panelu. Każdy SG ma inną pojemność, więc stała linia progu Grafany się tu nie sprawdzi, a seria
„90% pojemności” tak:

```json
"extraQueries": [
  {
    "alias": "Próg 90%",
    "query": "SELECT mean(\"VAL\") * 0.9 FROM \"MF.STG.SPACE\" WHERE {where} AND \"MTYPE\" = 'TOTAL.GB' AND $timeFilter GROUP BY time($__interval) fill(null)",
    "color": "red",
    "dashed": true
  }
]
```

Panel „LPAR1 / SG1” ma wtedy trzy zapytania: `A` TOTAL.GB, `B` USED.GB (serie z `seriesTag`) i `C` „Próg 90%”.

| Klucz | Znaczenie |
|---|---|
| `alias` | nazwa serii w legendzie; wzorce `{dashboard}`, `{panel}` |
| `query` | InfluxQL; znaczniki jak w `queries` (`{where}` = dashboard + panel + filtry, `{measurement}`, `{field}`…) oraz makra `$timeFilter`, `$__interval` |
| `color` | kolor serii (`red`, `orange`, `#RRGGBB`…) |
| `dashed` | linia przerywana bez wypełnienia (domyślnie `true`). Tak wygląda w Grafanie, na wykresach w mailach z alertem i w raportach |

`{where}` zawiera filtry blueprintu. Jeśli `filters` wyklucza wartość tagu, z której liczysz próg, wpisz warunki
w zapytaniu jawnie (`"LPAR" = '{dashboard}' AND "SGN" = '{panel}' AND ...`) zamiast `{where}`.

Istniejące panele dostaną nowe zapytania przy `provision apply <nazwa> --update`. Plan pokaże je jako
`seria "Próg 90%"`. Kolory ustawione ręcznie w Grafanie dla pozostałych serii zostają.

## Przykłady

**Jeden dashboard, serie z pól, bez systemów testowych:**

```json
{
  "$schema": "../../schemas/blueprint.schema.json",
  "measurement": "SYS.MEMORY",
  "fields": ["USED", "CACHED"],
  "grouping": { "panelTag": "SYSTEM" },
  "filters": { "SYSTEM": { "exclude": ["TEST*"] } },
  "dashboardTitle": "Pamięć systemów",
  "panelTitle": "{panel}",
  "seriesAlias": "{series}",
  "unit": "decgbytes",
  "queries": {
    "alert": "SELECT mean(\"USED\") / (mean(\"USED\") + mean(\"FREE\")) * 100 FROM \"SYS.MEMORY\" WHERE {where} AND $timeFilter GROUP BY time({interval}) fill(none)"
  },
  "alert": { "threshold": 90, "ruleGroup": "memory", "severity": "critical", "pendingPeriod": "10m" }
}
```

**Tylko produkcyjne LPAR-y, alert poniżej progu wolnego miejsca:**

```json
{
  "$schema": "../schemas/blueprint.schema.json",
  "measurement": "HF.STG_FREE",
  "field": "FREE_PCT",
  "grouping": { "dashboardTag": "LPAR", "panelTag": "SGN" },
  "filters": { "LPAR": { "include": ["PROD*"] } },
  "unit": "percent",
  "alert": { "threshold": 10, "evaluator": "lt", "ruleGroup": "storage-free", "severity": "critical" }
}
```

## Jak działa synchronizacja (`provision plan` / `provision apply`)

- **UID dashboardu** wynika z folderu i tytułu, więc ponowne uruchomienie nie tworzy duplikatów.
- Dopasowanie paneli odbywa się **po tytule**, a zapytań w panelu **po aliasie serii**. Zmiana `panelTitle` w
  schemacie tworzy nowe panele obok starych (stare można potem usunąć ręcznie). Zmiana `seriesAlias` przy
  `--update` podmienia zapytania panelu.
- **Nowe panele** (np. nowy storage group w danych) są dokładane do istniejących dashboardów, razem z regułą alertu.
- Nowe dashboardy dostają tag **`blueprint:<nazwa>`** (np. `blueprint:mf_bkp_hsm`). Po nim aplikacja rozpoznaje
  dashboard przeniesiony do innego folderu. Przy okazji można filtrować po nim listę dashboardów w Grafanie.
- Panele, których blueprint nie generuje (dodane ręcznie), i reguły założone ręcznie **nigdy nie są ruszane**.

Co robi każdy tryb:

| Zmiana | `apply` | `apply --update` | `apply --prune` |
|---|---|---|---|
| nowy dashboard / panel / reguła nowego panelu | tworzy | tworzy | tworzy |
| brak panelu podsumowania | dodaje | dodaje | dodaje |
| zmienione zapytanie, jednostka, opis osi panelu | – | **zmienia** | – |
| nowa seria w istniejącym panelu | – | **dokłada zapytanie** | – |
| zmienione `summaryPanel` (zapytanie, zakres, progi) | – | **zmienia** | – |
| zmieniona sekcja `alert` (próg, warunek, `pendingPeriod`, etykiety, tytuł) | – | **zmienia reguły** | – |
| istniejący panel bez reguły (np. usuniętej) | – | **zakłada regułę** | – |
| panel bez danych | pauzuje reguły | pauzuje reguły | **usuwa panel i reguły** |
| seria bez danych w aktywnym panelu | zostaje | zostaje | **usuwa zapytanie** |
| dashboard bez danych | pauzuje reguły | pauzuje reguły | **usuwa dashboard i reguły** (tylko gdy nie ma ręcznych paneli; inaczej usuwa jego wygenerowane panele) |

`provision plan <nazwa> [--update] [--prune]` pokazuje wszystkie te zmiany z wartościami „przed → po”, a akcje
wymagające flagi oznacza jako pominięte. Przed `--update` lub `--prune` zawsze najpierw uruchom plan.

**Uwaga:** `--update` nadpisuje ręczne zmiany w polach pochodzących z blueprintu (zapytanie, jednostka, próg
reguły...). Kolor, ukrycie serii, położenie i rozmiar panelu oraz ręczne progi zwykłych paneli zostają.

### Zmiana folderu

Folder dashboardów i ich reguł alertów ustawia `folderUid` w blueprincie (albo domyślnie `GRAFANA_FOLDER_UID`).
Folder musi już istnieć w Grafanie: jego UID jest w adresie, np. `/dashboards/f/mainframe-backup/...`.

```json
"folderUid": "mainframe-backup"
```

Po zmianie istniejące dashboardy są **przenoszone**, nie tworzone od nowa:

```bash
ga provision plan mf_bkp_hsm            # → przeniesienie dashboardu do innego folderu  [pominięte: wymaga --update]
ga provision apply mf_bkp_hsm --update  # przeniesienie dashboardów i ich reguł alertów
```

- UID dashboardu się nie zmienia: linki, zakładki i odnośniki w alertach działają dalej.
- Reguły alertów przechodzą do nowego folderu razem z dashboardem. Grupa reguł w nowym folderze dostaje
  `alert.evaluationInterval`.
- Bez `--update` nic nie jest przenoszone (zwykłe `apply` w cronie nie przesuwa dashboardów). Nie powstają też
  duplikaty w nowym folderze.
- Przeniesiony dashboard dostaje tag `blueprint:<nazwa>`, po którym kolejne `plan`, `apply` i `remove` znajdują
  go w nowym folderze. Nie usuwaj tego tagu.
- Gdy w innych folderach jest kilka pasujących dashboardów (ten sam tytuł), żaden nie jest przenoszony,
  a w logu pojawia się ostrzeżenie.

## Nieaktywne serie

InfluxDB nie usuwa kluczy serii, które przestały dostawać dane, więc wycofane LPAR-y czy storage groupy wciąż
widać w schemacie. Aplikacja sprawdza **faktyczne dane** z ostatnich `SERIES_INACTIVE_AFTER_HOURS` godzin
(domyślnie 168 = 7 dni; dla schematu można to zmienić polem `inactiveAfterHours`):

| Sytuacja | Co robi `provision apply` |
|---|---|
| seria bez danych w aktywnym panelu | nowy panel nie dostaje tej serii |
| panel bez danych, którego jeszcze nie ma | nie tworzy go (`preview` pokazuje `[NIEAKTYWNY]`) |
| dashboard bez danych, którego jeszcze nie ma | nie tworzy go (status `inactive`) |
| istniejący panel przestał dostawać dane | **pauzuje** jego reguły alertów (adnotacja `automation_inactive_since`), więc nie przychodzą maile „brak danych” |
| dane wróciły | **wznawia** te reguły |
| reguła wstrzymana ręcznie | nie dotyka jej, ani przy pauzowaniu, ani przy wznawianiu |

Między ustaniem danych a pauzą (do 7 dni) Grafana może wysyłać alerty „brak danych”. Jest to celowe: przerwa
w danych może oznaczać awarię zbierania metryk.

**`inactiveAfterHours: 0`** wyłącza sprawdzanie aktywności dla schematu: każda seria z `SHOW SERIES` jest aktywna
(bez pauzy reguł i usuwania z `--prune`). Dla danych zapisywanych rzadko i nieregularnie, gdzie żaden próg nie pasuje;
wycofaną serię trzeba wtedy wykluczyć filtrem (`filters`) albo usunąć z bazy.
