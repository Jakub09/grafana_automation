#!/usr/bin/env node
/**
 * Pakuje projekt do jednego, samorozpakowującego się pliku JS.
 *
 *   node tools/pack.mjs [--output plik.js] [--root katalog] [--exclude wzorzec]... [--include wzorzec]... [--full]
 *
 * Wynikowy plik nie ma zależności (tylko Node.js >= 22) i odtwarza projekt ze strukturą katalogów:
 *   node grafana-automation.bundle.js [katalog-docelowy] [--force] [--list] [--verify]
 *   node grafana-automation.bundle.js --update [katalog-instalacji] [--dry-run] [--prune]
 * --update aktualizuje istniejącą instalację w miejscu (bez kopiowania): pliki programu są podmieniane, pliki
 * użytkownika z .bundlekeep (konfiguracja, szablony...) - tylko dodawane, gdy ich brak; pliki usunięte z projektu
 * znikają (lista zainstalowanych w .bundle-files.json).
 *
 * Pomijane jest to, co w .gitignore (node_modules, dist, .env, logi...) i w .bundleignore (środowisko dev na
 * kontenerach, testy e2e), a zawsze: .git i samo archiwum. Gdy projekt jest podkatalogiem repozytorium (np. MF/HSM_monitoring),
 * liczą się też pliki .gitignore katalogów nadrzędnych aż do korzenia repo (wzorce przeliczone względem projektu). .bundleinclude - wzorce dołączane mimo .gitignore
 * (np. blueprints/ - konfiguracja poza gitem, ale w archiwum do wdrożenia); działa także z --full. W czystym archiwum package.json nie ma skryptów
 * odwołujących się do pominiętych plików, a z dokumentacji (*.md) usuwane są bloki
 * <!-- bundle:dev --> ... <!-- /bundle:dev -->. --full pakuje wszystko bez tych zmian.
 * Pliki zapisywane są binarnie (dowolny typ), z uprawnieniami (np. wykonywalność) i sumą SHA-256.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

const { values: args } = parseArgs({
    options: {
        root: { type: 'string', default: '.' },
        output: { type: 'string' },
        exclude: { type: 'string', multiple: true, default: [] },
        include: { type: 'string', multiple: true, default: [] },
        full: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h' },
    },
});

if (args.help) {
    console.log(`Użycie: node tools/pack.mjs [--output plik.js] [--root katalog] [--exclude wzorzec]... [--include wzorzec]...

  --output   plik wynikowy (domyślnie <nazwa>.bundle.js w katalogu projektu; nazwa z package.json,
             a bez niego z nazwy katalogu, np. HSM_monitoring -> hsm-monitoring)
  --exclude  dodatkowy wzorzec do pominięcia (składnia .gitignore), np. --exclude "analysis_*.md"
  --include  wzorzec do dołączenia mimo .gitignore, np. --include config/email-routing.json
  --full     pełna kopia: bez .bundleignore i bez czyszczenia package.json / dokumentacji (np. ze środowiskiem dev)`);
    process.exit(0);
}

const root = path.resolve(args.root);
const pkg = readJson(path.join(root, 'package.json'));
const name = pkg?.name
    ? pkg.name.replace(/[^\w.-]+/g, '-')
    : path.basename(root).replace(/[^a-zA-Z0-9.]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
const output = path.resolve(args.output ?? path.join(root, `${name}.bundle.js`));

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
        return null;
    }
}

// --- Wzorce w stylu .gitignore ---

/** Wzorzec .gitignore -> { regex, negate, dirOnly } */
function compilePattern(line) {
    let pattern = line.trim();
    const negate = pattern.startsWith('!');
    if (negate) pattern = pattern.slice(1);
    const dirOnly = pattern.endsWith('/');
    pattern = pattern.replace(/\/+$/, '');
    // Wzorzec bez "/" (poza końcowym) pasuje na dowolnej głębokości, z "/" - od katalogu głównego
    const anchored = pattern.includes('/');
    pattern = pattern.replace(/^\//, '');
    const body = pattern
        .split(/(\*\*\/?|\*|\?)/)
        .map(part => part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]'
            : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
        .join('');
    return { regex: new RegExp(`${anchored ? '^' : '(?:^|/)'}${body}$`), negate, dirOnly };
}

function loadPatterns(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf-8')
        .split(/\r?\n/)
        .filter(l => l.trim() && !l.trim().startsWith('#'))
        .map(compilePattern);
}

/**
 * .gitignore katalogów nadrzędnych (od korzenia repo - katalogu z .git - do rodzica projektu), wzorce względem projektu:
 * wzorzec bez "/" działa na każdej głębokości, wzorzec z "/" tylko gdy prowadzi do projektu (prefiks ścieżki jest obcinany).
 */
function loadParentPatterns() {
    const ancestors = [];
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(root, '.git'))) break;
        ancestors.unshift(dir);
        if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) break;
    }
    if (!ancestors.length || !fs.existsSync(path.join(ancestors[0], '.git'))) return [];
    const rules = [];
    for (const dir of ancestors) {
        const file = path.join(dir, '.gitignore');
        if (!fs.existsSync(file)) continue;
        const prefix = path.relative(dir, root).split(path.sep).join('/') + '/';
        for (const raw of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const negate = line.startsWith('!');
            const pattern = negate ? line.slice(1) : line;
            const anchored = pattern.replace(/\/+$/, '').includes('/');
            if (!anchored) rules.push(compilePattern(line));
            else if (pattern.replace(/^\//, '').startsWith(prefix)) {
                rules.push(compilePattern(`${negate ? '!' : ''}/${pattern.replace(/^\//, '').slice(prefix.length)}`));
            }
        }
    }
    return rules;
}

/** Pliki użytkownika (.bundlekeep): przy --update istniejące zostają nietknięte, brakujące są dodawane */
const keepRules = loadPatterns(path.join(root, '.bundlekeep'));
const isKept = (rel) => rel.split('/').some((_, i, parts) => isIgnored(parts.slice(0, i + 1).join('/'), i < parts.length - 1, keepRules));

// Reguły czystego archiwum - także do usuwania skryptów package.json, które z tych plików korzystają
const bundleRules = args.full ? [] : loadPatterns(path.join(root, '.bundleignore'));
const ignoreRules = [
    ...['.git/', '*.bundle.js'].map(compilePattern),
    ...loadParentPatterns(),
    ...loadPatterns(path.join(root, '.gitignore')),
    ...bundleRules,
    // pliki poza gitem, ale potrzebne we wdrożeniu (np. blueprints/) - także w pełnej kopii
    ...loadPatterns(path.join(root, '.bundleinclude')).map(r => ({ ...r, negate: !r.negate })),
    ...args.exclude.map(compilePattern),
    ...args.include.map(p => compilePattern(`!${p}`)),
];

/** Ostatnia pasująca reguła decyduje (jak w git) */
function isIgnored(relPath, isDir, rules = ignoreRules) {
    let ignored = false;
    for (const rule of rules) {
        if (rule.dirOnly && !isDir) continue;
        if (rule.regex.test(relPath)) ignored = !rule.negate;
    }
    return ignored;
}

/**
 * Ścieżka (plik albo wzorzec z *) leży w miejscu pominiętym przez .bundleignore - sama albo któryś z jej katalogów.
 * Reguły .gitignore się nie liczą: np. .env nie ma w archiwum, ale skrypty z --env-file=.env mają zostać.
 */
function isExcludedPath(token) {
    const clean = token.replace(/^\.\//, '').split(/[*?]/)[0].replace(/\/+$/, '');
    if (!clean || clean.startsWith('-') || clean.startsWith('/') || clean.includes('..')) return false;
    const parts = clean.split('/');
    for (let i = 1; i < parts.length; i++) {
        if (isIgnored(parts.slice(0, i).join('/'), true, bundleRules)) return true;
    }
    return isIgnored(clean, false, bundleRules) || isIgnored(clean, true, bundleRules);
}

/** Słowa polecenia wyglądające na ścieżki plików projektu */
const pathTokens = (command) => command.split(/[\s="']+/).filter(t => t.includes('/') || /^\.env\b|\.(sh|ts|mjs|js|ya?ml|json)$/.test(t));

/**
 * Czysty projekt: package.json bez skryptów odwołujących się do pominiętych plików (np. env:*, test:e2e),
 * tsconfig.json bez pominiętych katalogów, dokumentacja bez bloków <!-- bundle:dev -->.
 */
function transform(rel, content) {
    if (args.full) return { content, note: null };
    if (rel === 'package.json') {
        const pkgJson = JSON.parse(content.toString('utf-8'));
        const removed = Object.entries(pkgJson.scripts ?? {}).filter(([, cmd]) => pathTokens(cmd).some(isExcludedPath)).map(([n]) => n);
        for (const n of removed) delete pkgJson.scripts[n];
        return { content: Buffer.from(JSON.stringify(pkgJson, null, 2) + '\n'), note: removed.length ? `skrypty: ${removed.join(', ')}` : null };
    }
    if (rel === 'tsconfig.json') {
        const ts = JSON.parse(content.toString('utf-8'));
        const removed = (ts.include ?? []).filter(isExcludedPath);
        if (!removed.length) return { content, note: null };
        ts.include = ts.include.filter(p => !removed.includes(p));
        return { content: Buffer.from(JSON.stringify(ts, null, 2) + '\n'), note: `include: ${removed.join(', ')}` };
    }
    if (rel.endsWith('.md')) {
        const text = content.toString('utf-8');
        const stripped = text.replace(/[ \t]*<!-- bundle:dev -->[\s\S]*?<!-- \/bundle:dev -->[ \t]*\r?\n?/g, '');
        return stripped === text ? { content, note: null } : { content: Buffer.from(stripped.replace(/\n{3,}/g, '\n\n')), note: 'sekcje środowiska dev' };
    }
    return { content, note: null };
}

// --- Zbieranie plików ---

function collect(dir, prefix = '') {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const files = [];
    for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (abs === output) continue;
        // rozpakowana obok kopia tego projektu (domyślny katalog archiwum, np. ./grafana-automation) - nie pakujemy jej drugi raz
        if (!prefix && entry.isDirectory() && readJson(path.join(abs, 'package.json'))?.name === pkg?.name && pkg?.name) {
            console.warn(`Pominięto ${rel}/ - rozpakowana kopia projektu`);
            continue;
        }
        if (entry.isDirectory()) {
            // Katalogu ignorowanego nie przeszukujemy, chyba że jakaś reguła "!" może coś z niego przywrócić
            const canReinclude = ignoreRules.some(r => r.negate && r.regex.source.includes(entry.name));
            if (isIgnored(rel, true) && !canReinclude) continue;
            files.push(...collect(abs, rel));
        } else if (entry.isFile()) {
            if (!isIgnored(rel, false)) files.push(rel);
        }
        // dowiązania symboliczne i pliki specjalne są pomijane
    }
    return files;
}

const files = collect(root);
const cleaned = [];
const entries = files.map(rel => {
    const abs = path.join(root, rel);
    const { content, note } = transform(rel, fs.readFileSync(abs));
    if (note) cleaned.push(`${rel} (${note})`);
    return {
        path: rel,
        ...(isKept(rel) ? { keep: true } : {}),
        mode: fs.statSync(abs).mode & 0o777,
        size: content.length,
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
        data: content.toString('base64'),
    };
});

const archive = zlib.gzipSync(Buffer.from(JSON.stringify(entries)), { level: 9 });
const encoded = archive.toString('base64');
const totalSize = entries.reduce((sum, e) => sum + e.size, 0);
const meta = {
    name,
    version: pkg?.version ?? null,
    createdAt: new Date().toISOString(),
    files: entries.length,
    size: totalSize,
    sha256: crypto.createHash('sha256').update(archive).digest('hex'),
};

// Dane w liniach po 120 znaków - plik da się otworzyć w edytorze i przejrzeć w diffie
const dataLines = encoded.match(/.{1,120}/g).join('\n');

const bundle = `#!/usr/bin/env node
/*
 * Samorozpakowujące się archiwum projektu "${meta.name}"${meta.version ? ` ${meta.version}` : ''}.
 * Utworzone ${meta.createdAt} przez tools/pack.mjs - plików: ${meta.files}, rozmiar: ${(totalSize / 1024).toFixed(0)} KB.
 *
 * Użycie (wymaga tylko Node.js >= 22):
 *   node ${path.basename(output)} [katalog]                 nowa instalacja (domyślnie ./${meta.name})
 *   node ${path.basename(output)} --update [katalog]        aktualizacja instalacji w miejscu (domyślnie bieżący katalog
 *                                                   albo katalog archiwum); konfiguracja i szablony zostają
 *   node ${path.basename(output)} --update --dry-run        tylko pokazuje, co by się zmieniło
 *   node ${path.basename(output)} --list | --verify         lista plików / integralność archiwum
 */
'use strict';

const META = ${JSON.stringify(meta, null, 2)};

const DATA = \`
${dataLines}
\`;

(${extract.toString()})(META, DATA);
`;

fs.writeFileSync(output, bundle, { mode: 0o755 });
console.log(`Zapisano ${path.relative(process.cwd(), output) || output}: ${entries.length} plików, `
    + `${(totalSize / 1024).toFixed(0)} KB -> ${(bundle.length / 1024).toFixed(0)} KB (gzip + base64)`
    + (args.full ? ' - pełna kopia' : ''));
if (cleaned.length) console.log(`Wyczyszczone w archiwum:\n${cleaned.map(c => `  - ${c}`).join('\n')}`);

/**
 * Część wykonywana w archiwum (wstawiana do pliku .bundle.js przez toString - bez odwołań do zmiennych tego skryptu).
 * Nowa instalacja: zapis wszystkich plików (istniejące - tylko z --force). --update: aktualizacja w miejscu -
 * pliki programu podmieniane, pliki z flagą keep (.bundlekeep) tylko dodawane, gdy ich brak; pliki programu
 * z poprzedniej wersji, których nie ma w archiwum, usuwane (lista w .bundle-files.json).
 */
function extract(META, DATA) {
    // getBuiltinModule działa i w CommonJS, i w ESM (gdy obok jest package.json z "type": "module")
    // eslint-disable-next-line no-undef
    const load = (id) => (typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule(id) : require(id));
    const fs = load('node:fs');
    const path = load('node:path');
    const zlib = load('node:zlib');
    const crypto = load('node:crypto');

    const MANIFEST = '.bundle-files.json';
    const bundleName = path.basename(process.argv[1]);
    const argv = process.argv.slice(2);
    const flags = new Set(argv.filter(a => a.startsWith('--')));
    const positional = argv.filter(a => !a.startsWith('--'));
    const fail = (message) => {
        console.error('Błąd: ' + message);
        process.exit(1);
    };
    const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    if (flags.has('--help') || flags.has('-h')) {
        console.log([
            'Użycie:',
            '  node ' + bundleName + ' [katalog] [--force]           nowa instalacja (domyślnie ./' + META.name + ')',
            '  node ' + bundleName + ' --update [katalog] [--dry-run] [--prune]',
            '      aktualizacja istniejącej instalacji w miejscu; bez katalogu - bieżący katalog albo katalog archiwum',
            '      (gdy jest tam package.json projektu ' + META.name + '). Pliki programu są podmieniane, konfiguracja',
            '      i szablony (pliki użytkownika) zostają, nowe pliki użytkownika są dodawane, pliki usunięte z projektu',
            '      znikają. --dry-run - tylko lista zmian; --prune - usuwa też inne pliki spoza archiwum w katalogach',
            '      programu (np. src/), np. pozostałe po starszych wersjach.',
            '  node ' + bundleName + ' --list | --verify             lista plików / sprawdzenie sum kontrolnych',
        ].join('\n'));
        return;
    }
    const unknown = [...flags].filter(f => !['--force', '--list', '--verify', '--help', '--update', '--dry-run', '--prune'].includes(f));
    if (unknown.length) fail('nieznane opcje: ' + unknown.join(', '));

    // 1. Rozpakowanie i weryfikacja archiwum
    const archive = Buffer.from(DATA.replace(/\s+/g, ''), 'base64');
    if (sha256(archive) !== META.sha256) fail('archiwum jest uszkodzone (niezgodna suma SHA-256)');
    const entries = JSON.parse(zlib.gunzipSync(archive).toString('utf-8'));
    for (const e of entries) {
        if (sha256(Buffer.from(e.data, 'base64')) !== e.sha256) fail('uszkodzony plik w archiwum: ' + e.path);
    }

    if (flags.has('--list')) {
        for (const e of entries) console.log(String(e.size).padStart(9) + '  ' + e.path + (e.keep ? '  (plik użytkownika)' : ''));
        console.log('\n' + entries.length + ' plików, ' + (META.size / 1024).toFixed(0) + ' KB, utworzono ' + META.createdAt);
        return;
    }
    if (flags.has('--verify')) {
        console.log('OK: archiwum ' + META.name + ' jest kompletne (' + entries.length + ' plików, SHA-256 zgodne)');
        return;
    }

    // 2. Katalog docelowy
    const isInstallation = (dir) => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')).name === META.name;
        } catch {
            return false;
        }
    };
    const update = flags.has('--update');
    let target;
    if (positional[0]) target = path.resolve(positional[0]);
    else if (update) {
        target = [process.cwd(), path.dirname(path.resolve(process.argv[1]))].find(isInstallation);
        if (!target) fail('nie znaleziono instalacji ' + META.name + ' (package.json) w bieżącym katalogu ani obok archiwum. '
            + 'Podaj katalog: node ' + bundleName + ' --update /opt/' + META.name);
    } else target = path.resolve(META.name);
    const resolve = (rel) => {
        const abs = path.resolve(target, rel);
        if (abs !== target && !abs.startsWith(target + path.sep)) fail('niebezpieczna ścieżka: ' + rel);
        return abs;
    };
    const programFiles = entries.filter(e => !e.keep).map(e => e.path);
    const writeManifest = () => fs.writeFileSync(resolve(MANIFEST), JSON.stringify({
        name: META.name, version: META.version, createdAt: META.createdAt, installedAt: new Date().toISOString(), files: programFiles,
    }, null, 2) + '\n');

    // 3a. Nowa instalacja
    if (!update) {
        const existing = entries.filter(e => fs.existsSync(resolve(e.path)));
        if (existing.length && !flags.has('--force')) {
            fail('w ' + target + ' istnieje już ' + existing.length + ' plików z archiwum (np. ' + existing[0].path + ').\n'
                + '  Aktualizacja z zachowaniem konfiguracji: node ' + bundleName + ' --update ' + target + '\n'
                + '  Nadpisanie wszystkich plików (także konfiguracji i szablonów): --force');
        }
        for (const e of entries) {
            const abs = resolve(e.path);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            fs.writeFileSync(abs, Buffer.from(e.data, 'base64'), { mode: e.mode });
            fs.chmodSync(abs, e.mode);
        }
        writeManifest();
        console.log('Odtworzono ' + entries.length + ' plików w ' + target + (existing.length ? ' (nadpisano ' + existing.length + ')' : ''));
        if (entries.some(e => e.path === 'package.json')) {
            console.log('\nDalej:\n  cd ' + (path.relative(process.cwd(), target) || '.') + '\n  npm ci\n  cp .env.example .env   # uzupełnij konfigurację');
        }
        return;
    }

    // 3b. Aktualizacja w miejscu
    if (!isInstallation(target)) fail(target + ' nie zawiera instalacji ' + META.name + ' (brak package.json projektu). Nowa instalacja: bez --update');
    const dry = flags.has('--dry-run');
    const added = [], updated = [], kept = [];
    let unchanged = 0;
    for (const e of entries) {
        const abs = resolve(e.path);
        const data = Buffer.from(e.data, 'base64');
        if (!fs.existsSync(abs)) {
            added.push(e.path);
            if (!dry) {
                fs.mkdirSync(path.dirname(abs), { recursive: true });
                fs.writeFileSync(abs, data, { mode: e.mode });
            }
        } else if (sha256(fs.readFileSync(abs)) === e.sha256) unchanged++;
        else if (e.keep) kept.push(e.path);
        else {
            updated.push(e.path);
            if (!dry) {
                fs.writeFileSync(abs, data); // istniejący plik: właściciel, grupa i uprawnienia zostają
                if (e.mode & 0o111) fs.chmodSync(abs, fs.statSync(abs).mode | (e.mode & 0o111));
            }
        }
    }

    // pliki programu, których nie ma w nowej wersji: z listy poprzedniej instalacji (usuwane); inne pliki w katalogach
    // programu (np. po starszym archiwum bez listy) - wypisywane, usuwane z --prune
    const inArchive = new Set(entries.map(e => e.path));
    let previous = null;
    try {
        previous = JSON.parse(fs.readFileSync(resolve(MANIFEST), 'utf-8')).files;
    } catch {
        previous = null;
    }
    const removed = (previous ?? []).filter(p => !inArchive.has(p) && fs.existsSync(resolve(p)));
    // katalogi programu: tylko z plikami programu (bez plików użytkownika), np. src/, tools/
    const roots = [...new Set(programFiles.filter(p => p.includes('/')).map(p => p.split('/')[0]))]
        .filter(dir => !entries.some(e => e.keep && e.path.startsWith(dir + '/')));
    const walk = (rel) => fs.readdirSync(resolve(rel), { withFileTypes: true }).flatMap(d => {
        const child = rel + '/' + d.name;
        if (d.isDirectory()) return d.name === 'node_modules' ? [] : walk(child);
        return d.isFile() && !inArchive.has(child) && !removed.includes(child) ? [child] : [];
    });
    let unknownFiles = roots.filter(dir => fs.existsSync(resolve(dir))).flatMap(walk);
    if (flags.has('--prune')) {
        removed.push(...unknownFiles);
        unknownFiles = [];
    }
    if (!dry) {
        for (const rel of removed) {
            fs.rmSync(resolve(rel), { force: true });
            // puste katalogi po usuniętych plikach
            for (let dir = path.dirname(resolve(rel)); dir !== target && dir.startsWith(target + path.sep); dir = path.dirname(dir)) {
                try {
                    fs.rmdirSync(dir);
                } catch {
                    break;
                }
            }
        }
        writeManifest();
    }

    const show = (title, list) => {
        if (!list.length) return;
        console.log('\n' + title + ':');
        for (const p of list.slice(0, 40)) console.log('  ' + p);
        if (list.length > 40) console.log('  ... i ' + (list.length - 40) + ' innych');
    };
    console.log((dry ? 'Podgląd aktualizacji (nic nie zmieniono): ' : 'Zaktualizowano ') + target
        + ' do wersji z ' + META.createdAt + '\n  nowe: ' + added.length + ', podmienione: ' + updated.length
        + ', bez zmian: ' + unchanged + ', usunięte: ' + removed.length + ', zachowane pliki użytkownika: ' + kept.length);
    show(dry ? 'Zostałyby dodane' : 'Dodane', added);
    show(dry ? 'Zostałyby podmienione' : 'Podmienione', updated);
    show(dry ? 'Zostałyby usunięte (usunięte z projektu)' : 'Usunięte (usunięte z projektu)', removed);
    show('Zachowane bez zmian - Twoja wersja różni się od wersji w archiwum (konfiguracja, szablony)', kept);
    if (kept.length) console.log('  Nową wersję do porównania rozpakujesz obok: node ' + bundleName + ' /tmp/' + META.name + '-nowy');
    show('Pliki spoza archiwum w katalogach programu - nie usunięto (np. z wersji sprzed ' + MANIFEST + '; usunie je --prune)', unknownFiles);
    if (!dry && (added.length || updated.length || removed.length)) {
        const lock = [...added, ...updated].some(p => p === 'package.json' || p === 'package-lock.json');
        const cd = path.relative(process.cwd(), target) ? '\n  cd ' + target : '';
        console.log('\nDalej:' + cd
            + (lock ? '\n  npm ci                 # zmieniły się zależności' : '')
            + "\n  npm run build          # gdy usługa działa z dist/\n  # restart usługi, np. sudo systemctl restart " + META.name);
    }
}
