// Starts the coordinator. Configuration comes from the environment only:
//   CEREMONY_DIR    where the keys and transcript.json live; it must hold <circuit>_0000.zkey to start
//   CEREMONY_R1CS   the frozen r1cs (npm run compile writes build/joinsplit_32.r1cs)
//   CEREMONY_PTAU   the final, prepared phase-1 file
//   ALLOWED_ORIGIN  the app's origin, for CORS (for example https://app.example)
//   PORT            default 8787
//   MAX_BYTES       largest accepted upload; default 1.1 x the size of <circuit>_0000.zkey
import { existsSync } from 'node:fs';

import { Ceremony, createCoordinator } from './server.mjs';
import { DiskStorage } from './storage.mjs';

const need = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const files = { r1cs: need('CEREMONY_R1CS'), ptau: need('CEREMONY_PTAU') };
for (const path of Object.values(files)) if (!existsSync(path)) throw new Error(`${path} does not exist`);

const storage = new DiskStorage(need('CEREMONY_DIR'));
await storage.init();
const circuit = process.env.CEREMONY_CIRCUIT ?? 'joinsplit_32';
if (!(await storage.exists(`${circuit}_0000.zkey`))) throw new Error(`${circuit}_0000.zkey is missing`);

const maxBytes = Number(process.env.MAX_BYTES ?? Math.ceil((await storage.size(`${circuit}_0000.zkey`)) * 1.1));
const ceremony = new Ceremony({ storage, files, circuit, maxBytes });
await ceremony.load();

const port = Number(process.env.PORT ?? 8787);
createCoordinator({ ceremony, storage, maxBytes, allowedOrigin: process.env.ALLOWED_ORIGIN }).listen(port, () =>
  console.log(`coordinator on :${port}, ${ceremony.accepted.length} contributions so far`),
);
