// Coordinator tests on a tiny circuit and an UNSAFE throwaway phase 1: real snarkjs files, seconds to run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import * as snarkjs from 'snarkjs';

import { Ceremony, cleanName, contributionsFromLog, PHASE1_TURN_MS } from '../ceremony.mjs';
import { R2Storage } from '../r2.mjs';
import { createCoordinator } from '../server.mjs';
import { DiskStorage } from '../storage.mjs';

const require = createRequire(import.meta.url);
const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const work = fs.mkdtempSync(join(tmpdir(), 'moor-ceremony-test-'));
const files = {};
let storage;

async function compileTiny(dir) {
  // circom's WASI layer only sees the working directory, so compile from inside `dir` with relative paths.
  fs.copyFileSync(join(here, 'tiny.circom'), join(dir, 'tiny.circom'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const circom2 = require('circom2');
    const runner = new circom2.CircomRunner({
      args: ['tiny.circom', '--r1cs', '--prime', 'bls12381', '-o', '.'],
      env: {},
      preopens: { '.': '.' },
      bindings: { ...circom2.bindings, fs },
    });
    await runner.execute(fs.readFileSync(require.resolve('circom2/circom.wasm')));
  } finally {
    process.chdir(cwd);
  }
  return join(dir, 'tiny.r1cs');
}

async function contribute(from, to, name) {
  await snarkjs.zKey.contribute(from, to, name, `entropy for ${name}`);
}

before(async () => {
  files.r1cs = await compileTiny(work);
  const p0 = join(work, 'pot_0.ptau');
  const p1 = join(work, 'pot_1.ptau');
  files.ptau = join(work, 'pot_final.ptau');
  await snarkjs.powersOfTau.newAccumulator(await snarkjs.curves.getCurveFromName('bls12381'), 4, p0);
  await snarkjs.powersOfTau.contribute(p0, p1, 'phase 1', 'phase 1 entropy');
  await snarkjs.powersOfTau.preparePhase2(p1, files.ptau);
  storage = new DiskStorage(join(work, 'keys'));
  await storage.init();
  await snarkjs.zKey.newZKey(files.r1cs, files.ptau, storage.path('tiny_0000.zkey'));
});

after(async () => {
  // snarkjs keeps the curve's worker threads alive; without this the test process never exits.
  await (await snarkjs.curves.getCurveFromName('bls12381')).terminate();
  fs.rmSync(work, { recursive: true, force: true });
});

const ceremonyFor = (now = () => Date.now()) =>
  new Ceremony({ storage, files, circuit: 'tiny', maxBytes: 1_000_000, now });

test('cleans names and keeps anonymous contributors anonymous', () => {
  assert.equal(cleanName(undefined), 'anonymous');
  assert.equal(cleanName('   '), 'anonymous');
  assert.equal(cleanName('<script>Ann</script>'), 'scriptAnnscript');
  assert.equal(cleanName('x'.repeat(100)).length, 64);
});

test('reads the contribution list from snarkjs log lines', () => {
  const hash = 'ab'.repeat(64);
  const block = `contribution #1 Ann:\n\t\t${hash.slice(0, 32)} ${hash.slice(32, 64)}\n\t\t${hash.slice(64, 96)} ${hash.slice(96)}`;
  assert.deepEqual(contributionsFromLog(['noise', block]), [{ index: 1, name: 'Ann', hash }]);
});

test('accepts a direct extension from the contributor whose turn it is, and nothing else', async () => {
  const ceremony = ceremonyFor();
  await ceremony.load();
  const a = ceremony.join('Ann');
  const b = ceremony.join('');
  assert.equal(a.position, 0);
  assert.equal(b.position, 1);

  const good = join(work, 'ann.zkey');
  await contribute(storage.path('tiny_0000.zkey'), good, 'Ann');
  await assert.rejects(ceremony.contribute(b.ticket, fs.readFileSync(good)), /not your turn/);

  const entry = await ceremony.contribute(a.ticket, fs.readFileSync(good));
  assert.equal(entry.index, 1);
  assert.equal(entry.name, 'Ann');
  assert.match(entry.hash, /^[0-9a-f]{128}$/);
  assert.equal(ceremony.position(b.ticket), 0);
  assert.equal(ceremony.status().latest, 'tiny_0001.zkey');

  // A chain that skips Ann's contribution, even with the right length, is refused, and the turn is over.
  const stale = join(work, 'stale.zkey');
  const stale2 = join(work, 'stale2.zkey');
  await contribute(storage.path('tiny_0000.zkey'), stale, 'stale');
  await contribute(stale, stale2, 'stale again');
  await assert.rejects(ceremony.contribute(b.ticket, fs.readFileSync(stale2)), /does not extend/);
  assert.equal(ceremony.position(b.ticket), -1);
});

test('refuses two contributions at once, a key for another circuit and an oversize file', async () => {
  const ceremony = ceremonyFor();
  await ceremony.load();
  const before = ceremony.accepted.length;
  const latest = storage.path(ceremony.latestName());

  let t = ceremony.join('twice');
  const once = join(work, 'once.zkey');
  const twice = join(work, 'twice.zkey');
  await contribute(latest, once, 'one');
  await contribute(once, twice, 'two');
  await assert.rejects(ceremony.contribute(t.ticket, fs.readFileSync(twice)), /exactly one contribution/);

  t = ceremony.join('garbage');
  await assert.rejects(ceremony.contribute(t.ticket, Buffer.from('not a key')), /request refused|does not verify|Invalid/);

  t = ceremony.join('big');
  ceremony.maxBytes = 10;
  await assert.rejects(ceremony.contribute(t.ticket, fs.readFileSync(once)), /file too large/);
  assert.equal(ceremony.accepted.length, before);
});

test('hands the turn on when a contributor runs out of time', async () => {
  let clock = 0;
  const ceremony = ceremonyFor(() => clock);
  const a = ceremony.join('slow');
  const b = ceremony.join('next');
  assert.equal(ceremony.position(b.ticket), 1);
  clock += 16 * 60 * 1000;
  assert.equal(ceremony.position(a.ticket), -1);
  assert.equal(ceremony.position(b.ticket), 0);
});

test('serves status and keys over HTTP, and refuses out-of-turn uploads', async () => {
  const ceremony = ceremonyFor();
  await ceremony.load();
  const server = createCoordinator({ ceremony, storage, maxBytes: 1_000_000, allowedOrigin: 'http://app.test' });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const status = await (await fetch(`${base}/api/status`, { headers: { origin: 'http://app.test' } })).json();
    assert.equal(status.circuit, 'tiny');
    const key = await fetch(`${base}/api/keys/${status.latest}`);
    assert.equal(key.status, 200);
    assert.equal((await key.arrayBuffer()).byteLength, fs.statSync(storage.path(status.latest)).size);
    assert.equal((await fetch(`${base}/api/keys/..%2Ftranscript.json`)).status, 404);

    const { ticket } = await (
      await fetch(`${base}/api/queue`, { method: 'POST', body: JSON.stringify({ name: 'Http' }) })
    ).json();
    const other = await (await fetch(`${base}/api/queue`, { method: 'POST', body: '{}' })).json();
    const refused = await fetch(`${base}/api/contribute/${other.ticket}`, { method: 'POST', body: 'x' });
    assert.equal(refused.status, 409);

    const mine = join(work, 'http.zkey');
    await contribute(storage.path(status.latest), mine, 'Http');
    const accepted = await fetch(`${base}/api/contribute/${ticket}`, {
      method: 'POST',
      body: fs.readFileSync(mine),
    });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).index, status.contributions.length + 1);
  } finally {
    server.close();
  }
});

/** An S3-compatible stub: keeps objects in memory and refuses requests that are not SigV4-signed. */
async function s3Stub() {
  const objects = new Map();
  const { createServer } = await import('node:http');
  const server = createServer(async (req, res) => {
    if (!String(req.headers.authorization).startsWith('AWS4-HMAC-SHA256 ')) return res.writeHead(403).end();
    const key = req.url;
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      objects.set(key, Buffer.concat(chunks));
      return res.writeHead(200).end();
    }
    const body = objects.get(key);
    if (!body) return res.writeHead(404).end();
    res.writeHead(200, { 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  return { server, objects, endpoint: `http://127.0.0.1:${server.address().port}` };
}

test('keeps keys and the transcript in R2 through signed S3 requests', async () => {
  const stub = await s3Stub();
  try {
    const r2 = new R2Storage({
      endpoint: stub.endpoint,
      bucket: 'ceremony',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      scratch: join(work, 'r2-scratch'),
    });
    await r2.init();
    await r2.write('tiny_0000.zkey', fs.readFileSync(storage.path('tiny_0000.zkey')));
    assert.equal(await r2.exists('tiny_0000.zkey'), true);
    assert.equal(await r2.exists('tiny_0009.zkey'), false);
    assert.equal(await r2.size('tiny_0000.zkey'), fs.statSync(storage.path('tiny_0000.zkey')).size);
    assert.throws(() => r2.url('../escape'), /bad file name/);

    const ceremony = new Ceremony({ storage: r2, files, circuit: 'tiny', maxBytes: 1_000_000 });
    await ceremony.load();
    const { ticket } = ceremony.join('on r2');
    const mine = join(work, 'r2.zkey');
    await contribute(storage.path('tiny_0000.zkey'), mine, 'on r2');
    const entry = await ceremony.contribute(ticket, fs.readFileSync(mine));
    assert.equal(entry.index, 1);
    assert.equal(stub.objects.has('/ceremony/tiny_0001.zkey'), true);
    assert.equal((await r2.readJson('transcript.json')).contributions[0].name, 'on r2');

    const reloaded = new Ceremony({ storage: r2, files, circuit: 'tiny', maxBytes: 1_000_000 });
    await reloaded.load();
    assert.equal(reloaded.accepted.length, 1);
  } finally {
    stub.server.close();
  }
});

test('runs phase 1 in the same queue: Powers of Tau files that each add exactly one contribution', async () => {
  const dir = join(work, 'phase1');
  const p1 = new DiskStorage(dir);
  await p1.init();
  await snarkjs.powersOfTau.newAccumulator(await snarkjs.curves.getCurveFromName('bls12381'), 4, p1.path('pot_0000.ptau'));
  const ceremony = new Ceremony({ storage: p1, phase: 1, power: 4, maxBytes: 10_000_000 });
  await ceremony.load();
  assert.equal(ceremony.status().phase, 1);
  assert.equal(ceremony.status().latest, 'pot_0000.ptau');
  assert.equal(ceremony.turnMs, PHASE1_TURN_MS);

  const a = ceremony.join('Ann');
  const ann = join(work, 'p1_ann.ptau');
  await snarkjs.powersOfTau.contribute(p1.path('pot_0000.ptau'), ann, 'Ann', 'Ann entropy');
  const entry = await ceremony.contribute(a.ticket, fs.readFileSync(ann));
  assert.equal(entry.file, 'pot_0001.ptau');
  assert.match(entry.hash, /^[0-9a-f]{128}$/);
  assert.equal(ceremony.status().latest, 'pot_0001.ptau');
  assert.ok(await p1.exists('transcript-phase1.json'));

  // Built on pot_0000 again, it drops Ann's contribution.
  const b = ceremony.join('Bob');
  const stale = join(work, 'p1_stale.ptau');
  await snarkjs.powersOfTau.contribute(p1.path('pot_0000.ptau'), stale, 'Eve', 'Eve entropy');
  await assert.rejects(ceremony.contribute(b.ticket, fs.readFileSync(stale)), /exactly one contribution/);

  // Two at once, and a file closed with a beacon, are refused too.
  const c = ceremony.join('Cy');
  const one = join(work, 'p1_one.ptau');
  const two = join(work, 'p1_two.ptau');
  await snarkjs.powersOfTau.contribute(p1.path('pot_0001.ptau'), one, 'Cy', 'Cy entropy');
  await snarkjs.powersOfTau.contribute(one, two, 'Cy again', 'more');
  await assert.rejects(ceremony.contribute(c.ticket, fs.readFileSync(two)), /exactly one contribution/);
  const d = ceremony.join('Di');
  const beacon = join(work, 'p1_beacon.ptau');
  await snarkjs.powersOfTau.beacon(p1.path('pot_0001.ptau'), beacon, 'beacon', 'ab'.repeat(32), 10);
  await assert.rejects(ceremony.contribute(d.ticket, fs.readFileSync(beacon)), /beacon/);

  // A whole chain built for another power, one contribution long, is not this round's file.
  const e = ceremony.join('Eve');
  const other0 = join(work, 'p1_other0.ptau');
  const other1 = join(work, 'p1_other1.ptau');
  await snarkjs.powersOfTau.newAccumulator(await snarkjs.curves.getCurveFromName('bls12381'), 3, other0);
  await snarkjs.powersOfTau.contribute(other0, other1, 'Eve', 'Eve entropy');
  await assert.rejects(ceremony.contribute(e.ticket, fs.readFileSync(other1)), /power 4/);

  // A restart rebuilds the round from the phase-1 transcript.
  const again = new Ceremony({ storage: p1, phase: 1, power: 4, maxBytes: 10_000_000 });
  await again.load();
  assert.equal(again.status().latest, 'pot_0001.ptau');
});
