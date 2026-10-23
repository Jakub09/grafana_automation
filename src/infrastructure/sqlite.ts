/**
 * node:sqlite jest wbudowany w Node (22.13+), ale Node 22 oznacza go jako eksperymentalny i wypisuje
 * ostrzeżenie przy pierwszym użyciu - tylko to jedno ostrzeżenie jest wyciszane.
 */
export function loadSqlite(): typeof import('node:sqlite') {
    const original = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
        if (String(typeof warning === 'string' ? warning : warning.message).includes('SQLite')) return;
        return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require('node:sqlite') as typeof import('node:sqlite');
    } finally {
        process.emitWarning = original;
    }
}
