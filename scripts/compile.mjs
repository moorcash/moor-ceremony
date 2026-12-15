// Compiles the frozen circuit exactly as moor-core does (circom 2.2.3 through the pinned circom2 package, --O2,
// BLS12-381) into build/, then prints the r1cs SHA-256 to compare with the frozen value in README.md.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const circom2 = require('circom2');

// circom's WASI layer sees only the working directory, so every path below is relative to the repository root.
process.chdir(join(dirname(fileURLToPath(import.meta.url)), '..'));
fs.mkdirSync('build', { recursive: true });

const runner = new circom2.CircomRunner({
  args: [
    'circuit/circuits/main/joinsplit_32.circom',
    '--r1cs',
    '--wasm',
    '--prime',
    'bls12381',
    '--O2',
    '-l',
    'circuit/circuits',
    '-o',
    'build',
  ],
  env: {},
  preopens: { '.': '.' },
  bindings: { ...circom2.bindings, fs },
});
await runner.execute(fs.readFileSync(require.resolve('circom2/circom.wasm')));

const r1cs = fs.readFileSync('build/joinsplit_32.r1cs');
console.log(`r1cs SHA-256: ${createHash('sha256').update(r1cs).digest('hex')}`);
