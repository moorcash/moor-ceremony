// Writes the phase-2 table of TRANSCRIPT.md from the coordinator's transcript.json, so the published transcript is
// always what the coordinator accepted:  node coordinator/transcript.mjs <CEREMONY_DIR>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('usage: node coordinator/transcript.mjs <CEREMONY_DIR>');
const { contributions } = JSON.parse(readFileSync(join(dir, 'transcript.json'), 'utf8'));

const rows = contributions.map(
  (c) => `| ${c.index} | ${c.name.replace(/\|/g, '')} | \`${c.hash}\` | | \`${c.file}\` (SHA-256 \`${c.sha256}\`) |`,
);
const path = new URL('../TRANSCRIPT.md', import.meta.url);
const text = readFileSync(path, 'utf8');
const header = '| # | Contributor | Contribution hash | Their published hash | File |\n|---|---|---|---|---|\n';
const start = text.indexOf(header, text.indexOf('## Phase 2'));
if (start < 0) throw new Error('no phase-2 table in TRANSCRIPT.md');
const end = text.indexOf('\n\n', start + header.length - 1);
const table = header + rows.join('\n');
writeFileSync(path, text.slice(0, start) + table + (end < 0 ? '\n' : text.slice(end)));
console.log(`${rows.length} phase-2 contributions written to TRANSCRIPT.md`);
