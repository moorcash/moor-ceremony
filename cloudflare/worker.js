// The coordinator's Worker (ADR-0041). Key downloads come straight from R2; everything else under /api goes to the one
// coordinator container, which holds the queue and checks every upload with snarkjs.
import { Container, getContainer } from '@cloudflare/containers';

const KEY_FILE = /^\/api\/keys\/([a-z0-9_]+_\d{4}\.zkey|pot_\d{4}\.ptau)$/;

export class Coordinator extends Container {
  defaultPort = 8787;
  // The queue lives in the container's memory; keep it awake through the browser phase.
  sleepAfter = '24h';
  // It reads and writes R2 through the S3 API, which is outside Cloudflare's internal network.
  enableInternet = true;

  constructor(ctx, env) {
    super(ctx, env);
    this.envVars = {
      R2_ENDPOINT: env.R2_ENDPOINT,
      R2_BUCKET: env.R2_BUCKET,
      R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
      ALLOWED_ORIGIN: env.ALLOWED_ORIGIN,
      CEREMONY_PHASE: env.CEREMONY_PHASE ?? '2',
    };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = KEY_FILE.exec(url.pathname);
    if (key && request.method === 'GET') {
      const object = await env.KEYS.get(key[1]);
      if (!object) return Response.json({ error: 'no such key' }, { status: 404 });
      return new Response(object.body, {
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(object.size),
          'cache-control': 'public, max-age=31536000, immutable',
          ...(env.ALLOWED_ORIGIN ? { 'access-control-allow-origin': env.ALLOWED_ORIGIN, vary: 'origin' } : {}),
        },
      });
    }
    if (!url.pathname.startsWith('/api/')) return Response.json({ error: 'not found' }, { status: 404 });
    return getContainer(env.COORDINATOR).fetch(request);
  },
};
