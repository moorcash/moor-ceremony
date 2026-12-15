// Checks the circuit sources against circuit/SHA256SUMS, with line endings as committed (LF).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'circuit');
let ok = true;
for (const line of readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
  const [hash, file] = line.trim().split(/\s+/);
  const text = readFileSync(join(dir, 'circuits', file), 'utf8').replace(/\r\n/g, '\n');
  const actual = createHash('sha256').update(text).digest('hex');
  console.log(`${actual === hash ? 'ok  ' : 'BAD '} ${file}`);
  if (actual !== hash) ok = false;
}
process.exit(ok ? 0 : 1);
