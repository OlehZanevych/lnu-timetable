/**
 * Loads the browser solver from its TypeScript source, exactly as shipped, into Node.
 *
 * Types are stripped by `node:module` (22.13+), never compiled, so what is measured is literally the
 * file the application ships. A data URL cannot resolve a relative import, and the solver is two
 * modules — `timetable-solver.ts` and the search it runs, `timetable-gc-alns.ts` — so each `./x` is
 * replaced by the data URL of `x.ts`, loaded the same way.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

function dataUrl(path) {
  const js = stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'strip' })
    .replace(/(\bfrom\s*)'(\.{1,2}\/[^']+)'/g,
             (_, from, spec) => `${from}'${dataUrl(resolve(dirname(path), spec.endsWith('.ts') ? spec : `${spec}.ts`))}'`);
  return `data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`;
}

const cache = new Map();
export async function loadSolver(path) {
  const key = resolve(path);
  if (!cache.has(key)) cache.set(key, await import(dataUrl(key)));
  return cache.get(key);
}
