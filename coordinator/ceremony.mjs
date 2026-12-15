// The coordinator's rules, without HTTP: who may contribute now, and whether an uploaded key is exactly the previous
// key plus one contribution to the frozen circuit. The randomness stays on the contributor's device; this code only
// ever sees the resulting key, which is public anyway.
import { createHash, randomBytes } from 'node:crypto';

import * as snarkjs from 'snarkjs';

/** A contributor gets this long to download, contribute and upload once their turn starts. */
export const TURN_MS = 15 * 60 * 1000;
/** Phase 1 moves a file of about 150 MB each way and computes for several minutes, so its turns are longer. */
export const PHASE1_TURN_MS = 30 * 60 * 1000;

/** A longer queue is refused, so nobody can fill memory by joining over and over. */
export const MAX_QUEUE = 1000;

/** Names are shown publicly; keep them short and printable. */
const NAME_MAX = 64;

/**
 * Reads the contribution list snarkjs logs while it verifies a key: "contribution #N name:" followed by the hash, four
 * lines of hex. The beacon, if any, is logged differently and is not a contribution.
 */
export function contributionsFromLog(messages) {
  const list = [];
  for (let i = 0; i < messages.length; i++) {
    const head = /^contribution #(\d+) (.*):$/.exec(messages[i].split('\n')[0].trim());
    if (!head) continue;
    const rest = messages[i].includes('\n') ? messages[i].split('\n').slice(1) : messages.slice(i + 1, i + 5);
    const hash = rest
      .join(' ')
      .replace(/[^0-9a-fA-F]/g, '')
      .slice(0, 128)
      .toLowerCase();
    list.push({ index: Number(head[1]), name: head[2], hash });
  }
  return list.sort((a, b) => a.index - b.index);
}

/**
 * Reads the contributions snarkjs logs while it verifies a Powers of Tau file: "Contribution #N: name", then its next
 * challenge and its response hash (what the contributor publishes). A beacon is logged the same way and is followed by
 * its generator, so it is marked.
 */
export function phase1ContributionsFromLog(messages) {
  const list = [];
  for (let i = 0; i < messages.length; i++) {
    const head = /^Contribution #(\d+): ?(.*)$/.exec(messages[i].trim());
    if (!head) continue;
    const rest = messages.slice(i + 1);
    const end = rest.findIndex((m) => /^Contribution #/.test(m.trim()));
    const own = end < 0 ? rest : rest.slice(0, end);
    const response = own.find((m) => m.trim().startsWith('Response Hash'));
    const hash = (response ?? '').replace(/^\s*Response Hash:?/, '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
    const beacon = own.some((m) => m.trim().startsWith('Beacon generator'));
    list.push({ index: Number(head[1]), name: head[2], hash, beacon });
  }
  return list.sort((a, b) => a.index - b.index);
}

/**
 * The power a Powers of Tau file is built for, from its header section (type 1): magic "ptau", version, section count,
 * then the section's type and 64-bit size, the field size n8, the prime q in n8 bytes, and the power. `verify` checks a
 * file's chain from the empty accumulator of its own power, so the power has to be checked apart.
 */
export function ptauPower(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic !== 'ptau' || view.getUint32(12, true) !== 1) throw new Error('not a Powers of Tau file');
  const n8 = view.getUint32(24, true);
  return view.getUint32(28 + n8, true);
}

/** Verifies the whole chain of a Powers of Tau file; returns its contributions, oldest first. */
export async function verifyPtau(ptau) {
  const messages = [];
  const capture = (m) => messages.push(String(m));
  const logger = { debug: () => {}, info: capture, warn: capture, error: capture };
  const ok = await snarkjs.powersOfTau.verify(ptau, logger);
  return { ok: Boolean(ok), contributions: phase1ContributionsFromLog(messages) };
}

/** Verifies a key against the frozen r1cs and the final phase-1 file; returns its contributions, oldest first. */
export async function verifyKey(r1cs, ptau, zkey) {
  const messages = [];
  const capture = (m) => messages.push(String(m));
  const logger = { debug: () => {}, info: capture, warn: capture, error: capture };
  const ok = await snarkjs.zKey.verifyFromR1cs(r1cs, ptau, zkey, logger);
  return { ok: Boolean(ok), contributions: contributionsFromLog(messages) };
}

export function cleanName(name) {
  if (typeof name !== 'string') return 'anonymous';
  const trimmed = name
    .replace(/[^\p{L}\p{N} ._@-]/gu, '')
    .trim()
    .slice(0, NAME_MAX);
  return trimmed || 'anonymous';
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * One round, of phase 1 (Powers of Tau files `pot_NNNN.ptau`) or of phase 2 for one circuit (`<circuit>_NNNN.zkey`).
 * `storage` keeps the files; for phase 2, `files` names the frozen r1cs and final phase-1 file on local disk (snarkjs
 * reads them by path). The state is rebuilt from storage at start, so a restart loses only the queue, not the accepted
 * contributions.
 */
export class Ceremony {
  constructor({ storage, files = {}, circuit = 'joinsplit_32', phase = 2, power, maxBytes, turnMs, now = () => Date.now() }) {
    if (phase !== 1 && phase !== 2) throw new Error('phase must be 1 or 2');
    if (phase === 1 && !Number.isInteger(power)) throw new Error('phase 1 needs the round\'s power');
    this.power = power;
    this.storage = storage;
    this.files = files;
    this.circuit = circuit;
    this.phase = phase;
    this.maxBytes = maxBytes;
    this.now = now;
    this.turnMs = turnMs ?? (phase === 1 ? PHASE1_TURN_MS : TURN_MS);
    this.transcriptName = phase === 1 ? 'transcript-phase1.json' : 'transcript.json';
    this.queue = [];
    this.turn = null;
    this.accepted = [];
    this.busy = false;
  }

  /** Loads the accepted contributions recorded in storage. */
  async load() {
    this.accepted = (await this.storage.readJson(this.transcriptName))?.contributions ?? [];
  }

  fileName(index) {
    const n = String(index).padStart(4, '0');
    return this.phase === 1 ? `pot_${n}.ptau` : `${this.circuit}_${n}.zkey`;
  }

  latestName() {
    return this.fileName(this.accepted.length);
  }

  /** How many contributors are ahead of `ticket` (0: their turn now), or -1 if unknown or expired. */
  position(ticket) {
    this.advance();
    if (this.turn?.ticket === ticket) return 0;
    const i = this.queue.findIndex((q) => q.ticket === ticket);
    return i < 0 ? -1 : i + 1;
  }

  join(name) {
    if (this.queue.length >= MAX_QUEUE) throw new Error('the queue is full, try again later');
    const ticket = randomBytes(24).toString('hex');
    this.queue.push({ ticket, name: cleanName(name) });
    this.advance();
    return { ticket, position: this.position(ticket) };
  }

  leave(ticket) {
    if (this.turn?.ticket === ticket) this.turn = null;
    this.queue = this.queue.filter((q) => q.ticket !== ticket);
    this.advance();
  }

  /** Ends a turn that ran out of time and hands the next one out. */
  advance() {
    if (this.turn && this.now() > this.turn.until) this.turn = null;
    if (!this.turn && !this.busy && this.queue.length) {
      const next = this.queue.shift();
      this.turn = { ...next, until: this.now() + this.turnMs };
    }
  }

  status() {
    this.advance();
    return {
      phase: this.phase,
      circuit: this.circuit,
      latest: this.latestName(),
      contributions: this.accepted.map(({ index, name, hash, at }) => ({ index, name, hash, at })),
      waiting: this.queue.length + (this.turn ? 1 : 0),
    };
  }

  /**
   * Accepts `bytes` from the contributor whose turn it is if it verifies against the frozen circuit and phase 1 and
   * lists exactly the accepted contributions plus one new one. Returns the new contribution; throws with a short
   * message otherwise. The turn ends either way, so a bad upload cannot hold the queue.
   */
  async contribute(ticket, bytes) {
    this.advance();
    if (this.turn?.ticket !== ticket) throw new Error('not your turn');
    if (bytes.length > this.maxBytes) {
      this.turn = null;
      throw new Error('file too large');
    }
    const { name } = this.turn;
    this.busy = true;
    const candidate = `candidate_${ticket}.${this.phase === 1 ? 'ptau' : 'zkey'}`;
    try {
      if (this.phase === 1 && ptauPower(bytes) !== this.power)
        throw new Error(`the file is not built for power ${this.power}`);
      const path = await this.storage.writeTemp(candidate, bytes);
      const { ok, contributions } =
        this.phase === 1 ? await verifyPtau(path) : await verifyKey(this.files.r1cs, this.files.ptau, path);
      if (!ok)
        throw new Error(this.phase === 1 ? 'the file does not verify' : 'the key does not verify against the frozen circuit');
      if (contributions.some((c) => c.beacon)) throw new Error('the file carries a beacon');
      if (contributions.length !== this.accepted.length + 1)
        throw new Error('the file must add exactly one contribution to the latest one');
      this.accepted.forEach((c, i) => {
        if (contributions[i].hash !== c.hash) throw new Error('the file does not extend the latest one');
      });
      const added = contributions.at(-1);
      const entry = {
        index: this.accepted.length + 1,
        name,
        hash: added.hash,
        file: this.fileName(this.accepted.length + 1),
        sha256: sha256(bytes),
        at: new Date(this.now()).toISOString(),
      };
      await this.storage.write(entry.file, bytes);
      this.accepted.push(entry);
      await this.storage.writeJson(this.transcriptName, {
        phase: this.phase,
        circuit: this.circuit,
        contributions: this.accepted,
      });
      return entry;
    } finally {
      await this.storage.removeTemp(candidate);
      this.busy = false;
      this.turn = null;
      this.advance();
    }
  }
}
