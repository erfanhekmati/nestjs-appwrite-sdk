/**
 * Writes a CommonJS copy (`.d.cts`) of every declaration file in `dist`.
 *
 * node-appwrite declares its classes once for `import` and once for `require`, and `Client` has
 * private fields, so TypeScript treats the two as unrelated. A CommonJS application needs
 * declarations that resolve node-appwrite the way its own code does, which `.d.cts` files do.
 * There is one JavaScript build: only the types come twice.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

/** A relative module specifier ending in `.js`, after `from`, `import` or `import(`. */
const RELATIVE_SPECIFIER = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]*)\.js\2/g;

const names = await readdir(dist, { recursive: true });
const declarations = names.filter((name) => name.endsWith('.d.ts'));
if (declarations.length === 0) {
  throw new Error('No declaration files in dist. Run the TypeScript build first.');
}

await Promise.all(
  declarations.map(async (name) => {
    const source = await readFile(join(dist, name), 'utf8');
    const copy = source.replace(RELATIVE_SPECIFIER, '$1$2$3.cjs$2');
    await writeFile(join(dist, name.replace(/\.d\.ts$/, '.d.cts')), copy);
  }),
);
