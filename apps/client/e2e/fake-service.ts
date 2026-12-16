// apps/client/e2e/fake-service.ts -- a FAKE connected service for the browser
// tests that need "Run a workflow": one loopback http server that is the
// issuer, a consent page that agrees at once and the two workflow routes
// gateway calls (the same one run-workflow.e2e.ts describes at length).

import http from 'node:http';
import { createHash } from 'node:crypto';

import { portOf } from './harness.ts';

export const SERVICE = {
  name: 'clanker-chat',
  label: 'Shared workspace',
  scopes: ['library:read', 'workflow:run', 'offline_access'],
  access: 'at-mobile-e2e-secret',
  refresh: 'rt-mobile-e2e-secret',
};

/** A workflow launch the fake service took: the workflow's slug and the body it was started with. */
export interface Launch {
  slug: string;
  body: unknown;
}

export interface FakeService {
  url: string;
  launches: Launch[];
  close(): Promise<void>;
}

export async function startService(): Promise<FakeService> {
  const codes = new Map<string, string | null>(); // code -> code_challenge
  const launches: Launch[] = [];
  let n = 0;
  let url = '';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const u = new URL(req.url ?? '', 'http://x');
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && u.pathname === '/.well-known/oauth-protected-resource/mcp') return send(200, { resource: `${url}/mcp/`, authorization_servers: [`${url}/as`] });
      if (req.method === 'GET' && u.pathname === '/.well-known/oauth-authorization-server/as') {
        return send(200, { issuer: `${url}/as`, authorization_endpoint: `${url}/as/authorize`, token_endpoint: `${url}/as/token`, code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true });
      }
      if (req.method === 'GET' && u.pathname === '/as/authorize') {
        const p = u.searchParams;
        const code = `code-${++n}`;
        codes.set(code, p.get('code_challenge'));
        const back = new URL(p.get('redirect_uri') ?? '');
        back.searchParams.set('code', code);
        back.searchParams.set('state', p.get('state') || '');
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (req.method === 'POST' && u.pathname === '/as/token') {
        const form: Record<string, string> = Object.fromEntries(new URLSearchParams(raw));
        const challenge = codes.get(form.code ?? '');
        const s256 = createHash('sha256').update(form.code_verifier || '').digest('base64url');
        if (form.grant_type !== 'authorization_code' || !challenge || challenge !== s256) return send(400, { error: 'invalid_grant' });
        codes.delete(form.code ?? '');
        return send(200, { access_token: SERVICE.access, token_type: 'bearer', expires_in: 3600, refresh_token: SERVICE.refresh, scope: SERVICE.scopes.join(' ') });
      }
      if (u.pathname.startsWith('/api/v1/')) {
        if (req.headers.authorization !== `Bearer ${SERVICE.access}`) return send(401, { error: { code: 'UNAUTHORIZED', message: 'no' } });
        if (req.method === 'GET' && u.pathname === '/api/v1/workflows/definitions') {
          return send(200, {
            workflows: [
              { slug: 'pr-review', name: 'PR review', description: 'Review a pull request and post notes', category: 'dev', inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The pull request' } }, required: ['url'] } },
              { slug: 'nightly', name: 'Nightly', description: '', category: 'general', inputSchema: null },
            ],
          });
        }
        const m = /^\/api\/v1\/workflows\/([^/]+)\/launch$/.exec(u.pathname);
        if (req.method === 'POST' && m) {
          launches.push({ slug: m[1] ?? '', body: raw ? JSON.parse(raw) : null });
          return send(201, { runId: `run-${m[1]}-${launches.length}`, status: 'started' });
        }
      }
      return send(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  url = `http://127.0.0.1:${portOf(server)}`;
  return { url, launches, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
