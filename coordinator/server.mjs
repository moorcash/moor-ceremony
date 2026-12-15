// HTTP front of the coordinator (ADR-0040). Anyone may read the status and download the latest key; only the
// contributor whose turn it is may upload, and every upload is checked before it is accepted.
//
//   GET  /api/status              circuit, latest key name, accepted contributions, how many are waiting
//   POST /api/queue               { name? } -> { ticket, position }
//   GET  /api/queue/:ticket       { position }  (0: your turn)
//   DELETE /api/queue/:ticket     leave the queue
//   GET  /api/keys/:file          a key file (the latest is named in the status)
//   POST /api/contribute/:ticket  the new key as the request body -> { index, hash }
import { createServer } from 'node:http';

import { Ceremony } from './ceremony.mjs';

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

/** At most `limit` requests per address per minute, for the endpoints that change state. */
function rateLimiter(limit, now = () => Date.now()) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((at) => t - at < 60_000);
    recent.push(t);
    hits.set(key, recent);
    return recent.length <= limit;
  };
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('file too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createCoordinator({ ceremony, storage, allowedOrigin, maxBytes, limit = 20 }) {
  const allow = rateLimiter(limit);

  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (allowedOrigin && origin === allowedOrigin) {
      res.setHeader('access-control-allow-origin', allowedOrigin);
      res.setHeader('vary', 'origin');
    }
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, POST, DELETE');
      res.setHeader('access-control-allow-headers', 'content-type');
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url, 'http://coordinator');
    const parts = url.pathname.split('/').filter(Boolean);
    const client = req.socket.remoteAddress ?? 'unknown';
    try {
      if (req.method !== 'GET' && !allow(client)) return json(res, 429, { error: 'too many requests' });

      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, ceremony.status());

      if (parts[0] === 'api' && parts[1] === 'queue') {
        if (req.method === 'POST' && parts.length === 2) {
          const body = await readBody(req, 4096);
          const { name } = body.length ? JSON.parse(body.toString('utf8')) : {};
          return json(res, 200, ceremony.join(name));
        }
        if (req.method === 'GET' && parts.length === 3) return json(res, 200, { position: ceremony.position(parts[2]) });
        if (req.method === 'DELETE' && parts.length === 3) {
          ceremony.leave(parts[2]);
          return json(res, 200, { left: true });
        }
      }

      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'keys' && parts.length === 3) {
        if (!/^([a-z0-9_]+_\d{4}\.zkey|pot_\d{4}\.ptau)$/.test(parts[2]) || !(await storage.exists(parts[2])))
          return json(res, 404, { error: 'no such key' });
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': await storage.size(parts[2]),
          'cache-control': 'public, max-age=31536000, immutable',
        });
        (await storage.stream(parts[2])).pipe(res);
        return;
      }

      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'contribute' && parts.length === 3) {
        if (ceremony.position(parts[2]) !== 0) return json(res, 409, { error: 'not your turn' });
        const bytes = await readBody(req, maxBytes);
        const entry = await ceremony.contribute(parts[2], bytes);
        return json(res, 200, { index: entry.index, hash: entry.hash });
      }

      return json(res, 404, { error: 'not found' });
    } catch (error) {
      // Messages are short and say only what was wrong with the request; nothing internal is sent back.
      const status = error.status ?? (error instanceof SyntaxError ? 400 : 422);
      const known = ['not your turn', 'file too large', 'the queue is full, try again later'].includes(error.message) || /^the key /.test(error.message);
      return json(res, status, { error: known ? error.message : 'request refused' });
    }
  });
}

export { Ceremony };
