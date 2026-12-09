import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

for (const [dir, type] of [
  ['dist/esm', 'module'],
  ['dist/cjs', 'commonjs'],
]) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type }, null, 2) + '\n', 'utf8');
}
