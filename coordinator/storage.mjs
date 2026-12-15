// Where the keys and the transcript live. Local disk for now; another backend only has to offer the same methods.
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SAFE_NAME = /^[a-z0-9_.-]+$/;

function checked(name) {
  if (!SAFE_NAME.test(name) || name.includes('..')) throw new Error(`bad file name ${name}`);
  return name;
}

export class DiskStorage {
  constructor(dir) {
    this.dir = dir;
  }

  path(name) {
    return join(this.dir, checked(name));
  }

  async init() {
    await mkdir(join(this.dir, 'tmp'), { recursive: true });
  }

  async exists(name) {
    return existsSync(this.path(name));
  }

  async size(name) {
    return (await stat(this.path(name))).size;
  }

  stream(name) {
    return createReadStream(this.path(name));
  }

  /** Writes through a temporary file, so a reader never sees half a key. */
  async write(name, bytes) {
    const tmp = join(this.dir, 'tmp', `${checked(name)}.partial`);
    await writeFile(tmp, bytes);
    await rename(tmp, this.path(name));
  }

  async readJson(name) {
    return existsSync(this.path(name)) ? JSON.parse(await readFile(this.path(name), 'utf8')) : undefined;
  }

  async writeJson(name, value) {
    await this.write(name, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  }

  /** A scratch file snarkjs can read by path; removed with removeTemp. */
  async writeTemp(name, bytes) {
    const path = join(this.dir, 'tmp', checked(name));
    await writeFile(path, bytes);
    return path;
  }

  async removeTemp(name) {
    await rm(join(this.dir, 'tmp', checked(name)), { force: true });
  }
}
