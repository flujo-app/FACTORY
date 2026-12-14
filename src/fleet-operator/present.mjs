import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { validateViewerToken } from '../presentation-protocol.mjs';
import { readFleetView } from './view.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export const FLEET_PRESENTATION_CAPABILITIES = Object.freeze({ fleets: true, commands: false });

function send(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
    ...(status === 405 ? { Allow: 'GET' } : {}), ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}) });
  response.end(`${JSON.stringify(payload)}\n`);
}

/**
 * Read-only views of cloud-lite fleets for a screen (FLUJO's Waves FACTORY view), one per fleet folder: GET
 * /v1/fleets lists them all, GET /v1/fleets/<id> one. Same rules as the presentation server (BRAIN_ONLINE_INTEGRATION.md):
 * bearer viewer token, 127.0.0.1 only, no commands. A fleet whose files cannot be read is listed with an error.
 */
export function createFleetPresentationServer({ fleets, token, clock = Date.now, read = readFleetView } = {}) {
  if (!Array.isArray(fleets) || !fleets.length || fleets.length > 64) throw new TypeError('Give one to 64 fleets: [{ id, directory }].');
  const ids = new Set();
  for (const fleet of fleets) {
    if (!ID.test(fleet?.id ?? '') || ids.has(fleet.id)) throw new TypeError(`Fleet ids are unique names (letters, digits, . _ -): ${fleet?.id}`);
    if (typeof fleet.directory !== 'string' || !isAbsolute(fleet.directory)) throw new TypeError(`Fleet ${fleet.id} needs the absolute path of its folder.`);
    ids.add(fleet.id);
  }
  validateViewerToken(token);
  const tokenDigest = createHash('sha256').update(token).digest();
  const view = fleet => {
    try { return read(fleet.directory, { fleetId: fleet.id, now: clock() }); }
    catch { return { schemaVersion: 1, fleetId: fleet.id, observedAt: new Date(clock()).toISOString(), state: 'unavailable', error: 'FLEET_UNAVAILABLE' }; }
  };
  const server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => {
    try {
      const authorization = request.headers.authorization;
      const given = typeof authorization === 'string' && /^Bearer [A-Za-z0-9_-]{32,256}$/.test(authorization) ? authorization.slice(7) : '';
      if (!timingSafeEqual(tokenDigest, createHash('sha256').update(given).digest())) return send(response, 401, { error: { code: 'UNAUTHORIZED' } });
      if (request.method !== 'GET') return send(response, 405, { error: { code: 'METHOD_NOT_ALLOWED' } });
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.search) return send(response, 400, { error: { code: 'INVALID_QUERY' } });
      const envelope = { schemaVersion: 1, observedAt: new Date(clock()).toISOString(), scope: 'cloud-lite-fleets', capabilities: FLEET_PRESENTATION_CAPABILITIES };
      if (url.pathname === '/v1/fleets') return send(response, 200, { ...envelope, fleets: fleets.map(view) });
      const one = /^\/v1\/fleets\/([^/]+)$/.exec(url.pathname);
      const fleet = one && fleets.find(candidate => candidate.id === decodeURIComponent(one[1]));
      if (!fleet) return send(response, 404, { error: { code: 'FLEET_NOT_FOUND' } });
      return send(response, 200, { ...envelope, fleet: view(fleet) });
    } catch {
      send(response, 503, { error: { code: 'FLEET_STATE_UNAVAILABLE' } });
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5000;
  server.maxConnections = 64;
  server.on('clientError', (_error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  return server;
}

/** Listens on 127.0.0.1 only (default port 4344). */
export async function startFleetPresentationServer({ host = '127.0.0.1', port = 4344, ...options } = {}) {
  if (host !== '127.0.0.1' || !Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError('The fleet view listens on 127.0.0.1 only.');
  const server = createFleetPresentationServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  return server;
}
