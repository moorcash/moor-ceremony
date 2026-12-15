// Starts the coordinator. Configuration comes from the environment only:
//   STORAGE         "disk" (default) or "r2"
//   CEREMONY_DIR    disk: where the keys and transcript.json live; r2: scratch space for files snarkjs reads by path
//   CEREMONY_R1CS   the frozen r1cs (npm run compile writes build/joinsplit_32.r1cs)
//   CEREMONY_PTAU   the final, prepared phase-1 file; with r2, downloaded from the bucket's pot_final.ptau if missing
//   R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY   r2 only, from secrets, never from files
//   ALLOWED_ORIGIN  the app's origin, for CORS (for example https://app.example)
//   PORT            default 8787
//   MAX_BYTES       largest accepted upload; default 1.1 x the size of <circuit>_0000.zkey
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { R2Storage } from './r2.mjs';
import { Ceremony, createCoordinator } from './server.mjs';
import { DiskStorage } from './storage.mjs';

/** SHA-256 of the r1cs frozen by ADR-0038; the coordinator refuses to start on anything else. */
const FROZEN_R1CS = '0af6ab281133c2fddf9bf247209dd8ebf4d520c4e31ae7f275d15bf7085a8795';

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const r2 = process.env.STORAGE === 'r2';
const storage = r2
  ? new R2Storage({
      endpoint: need('R2_ENDPOINT'),
      bucket: need('R2_BUCKET'),
      accessKeyId: need('R2_ACCESS_KEY_ID'),
      secretAccessKey: need('R2_SECRET_ACCESS_KEY'),
      scratch: need('CEREMONY_DIR'),
    })
  : new DiskStorage(need('CEREMONY_DIR'));
await storage.init();

const files = { r1cs: need('CEREMONY_R1CS'), ptau: need('CEREMONY_PTAU') };
if (r2 && !existsSync(files.ptau)) await storage.download('pot_final.ptau', files.ptau);
for (const path of Object.values(files)) if (!existsSync(path)) throw new Error(`${path} does not exist`);
const circuit = process.env.CEREMONY_CIRCUIT ?? 'joinsplit_32';
if (circuit === 'joinsplit_32') {
  const hash = createHash('sha256').update(readFileSync(files.r1cs)).digest('hex');
  if (hash !== FROZEN_R1CS) throw new Error(`the r1cs is not the frozen one (${hash})`);
}
if (!(await storage.exists(`${circuit}_0000.zkey`))) throw new Error(`${circuit}_0000.zkey is missing`);

const maxBytes = Number(process.env.MAX_BYTES ?? Math.ceil((await storage.size(`${circuit}_0000.zkey`)) * 1.1));
const ceremony = new Ceremony({ storage, files, circuit, maxBytes });
await ceremony.load();

const port = Number(process.env.PORT ?? 8787);
createCoordinator({ ceremony, storage, maxBytes, allowedOrigin: process.env.ALLOWED_ORIGIN }).listen(port, () =>
  console.log(`coordinator on :${port} (${r2 ? 'R2' : 'disk'}), ${ceremony.accepted.length} contributions so far`),
);
