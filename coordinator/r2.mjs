// R2 storage for the coordinator (ADR-0041), through R2's S3-compatible API, signed with aws4fetch. Same methods as
// DiskStorage. The keys and transcript.json live in the bucket; the container's own disk only holds scratch files,
// since it does not survive a restart.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { AwsClient } from 'aws4fetch';

const SAFE_NAME = /^[a-z0-9_.-]+$/;

function checked(name) {
  if (!SAFE_NAME.test(name) || name.includes('..')) throw new Error(`bad file name ${name}`);
  return name;
}

export class R2Storage {
  /**
   * @param {{ endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; scratch: string }} options
   *   `endpoint` is the account's S3 endpoint, https://<account id>.r2.cloudflarestorage.com.
   */
  constructor({ endpoint, bucket, accessKeyId, secretAccessKey, scratch }) {
    this.base = `${endpoint.replace(/\/+$/, '')}/${bucket}`;
    this.client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
    this.scratch = scratch;
  }

  url(name) {
    return `${this.base}/${checked(name)}`;
  }

  async request(name, init = {}) {
    const res = await this.client.fetch(this.url(name), init);
    if (!res.ok && res.status !== 404) throw new Error(`R2 ${init.method ?? 'GET'} ${name}: ${res.status}`);
    return res;
  }

  async init() {
    await mkdir(join(this.scratch, 'tmp'), { recursive: true });
  }

  async exists(name) {
    return (await this.request(name, { method: 'HEAD' })).ok;
  }

  async size(name) {
    const res = await this.request(name, { method: 'HEAD' });
    if (!res.ok) throw new Error(`${name} is not in the bucket`);
    return Number(res.headers.get('content-length'));
  }

  async stream(name) {
    const res = await this.request(name);
    if (!res.ok || !res.body) throw new Error(`${name} is not in the bucket`);
    return Readable.fromWeb(res.body);
  }

  /** One PUT: R2 never shows a half-written object. */
  async write(name, bytes) {
    await this.request(name, { method: 'PUT', body: bytes });
  }

  async readJson(name) {
    const res = await this.request(name);
    return res.ok ? res.json() : undefined;
  }

  async writeJson(name, value) {
    await this.write(name, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  }

  /** Downloads an object to the scratch disk, for snarkjs, which reads files by path. */
  async download(name, path) {
    const res = await this.request(name);
    if (!res.ok) throw new Error(`${name} is not in the bucket`);
    await writeFile(path, Buffer.from(await res.arrayBuffer()));
    return path;
  }

  async writeTemp(name, bytes) {
    const path = join(this.scratch, 'tmp', checked(name));
    await writeFile(path, bytes);
    return path;
  }

  async removeTemp(name) {
    await rm(join(this.scratch, 'tmp', checked(name)), { force: true });
  }
}
