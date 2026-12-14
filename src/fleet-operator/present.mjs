import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { validateViewerToken } from '../presentation-protocol.mjs';
import { readFleetView } from './view.mjs';
import { readFleetOperatorRequest, requestFleetOperator } from './operator.mjs';
import { CONTROL_KINDS, ControlRequestError, controlRequest } from './control.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const REQUEST_ID = /^[a-z0-9-]{3,64}$/;
const MAX_BODY = 16 * 1024;
export const FLEET_PRESENTATION_CAPABILITIES = Object.freeze({ fleets: true, commands: false });

function send(response, status, payload, allow = 'GET') {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
    ...(status === 405 ? { Allow: allow } : {}), ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}) });
  response.end(`${JSON.stringify(payload)}\n`);
}
const digest = value => createHash('sha256').update(value).digest();

/** The JSON body of a request, at most MAX_BODY bytes. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    // A body that is too large is read to its end (bounded by requestTimeout) and dropped, so the answer still arrives.
    request.on('data', chunk => { size += chunk.length; if (size <= MAX_BODY) chunks.push(chunk); });
    request.on('end', () => {
      if (size > MAX_BODY) return reject(new ControlRequestError('BODY_TOO_LARGE', `A request body is at most ${MAX_BODY} bytes.`));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ControlRequestError('INVALID_JSON', 'The body is one JSON object.')); }
    });
    request.on('error', reject);
  });
}

/**
 * Views of cloud-lite fleets for a screen (FLUJO's Waves FACTORY view), one per fleet folder: GET /v1/fleets lists
 * them all, GET /v1/fleets/<id> one. Same rules as the presentation server (BRAIN_ONLINE_INTEGRATION.md): bearer
 * viewer token, 127.0.0.1 only. A fleet whose files cannot be read is listed with an error.
 *
 * With a `controlToken` (its own, never the viewer token) it is also the fleets' control door (FACTORY#160):
 * POST /v1/fleets/<id>/requests files one request for the fleet's operator (CONTROL_FIELDS: only those kinds, every
 * field checked) and answers with its id; GET /v1/fleets/<id>/requests/<request id> says where it stands. Only the
 * control token may file; either token may read.
 */
export function createFleetPresentationServer({ fleets, token, controlToken, clock = Date.now, read = readFleetView } = {}) {
  if (!Array.isArray(fleets) || !fleets.length || fleets.length > 64) throw new TypeError('Give one to 64 fleets: [{ id, directory }].');
  const ids = new Set();
  for (const fleet of fleets) {
    if (!ID.test(fleet?.id ?? '') || ids.has(fleet.id)) throw new TypeError(`Fleet ids are unique names (letters, digits, . _ -): ${fleet?.id}`);
    if (typeof fleet.directory !== 'string' || !isAbsolute(fleet.directory)) throw new TypeError(`Fleet ${fleet.id} needs the absolute path of its folder.`);
    ids.add(fleet.id);
  }
  validateViewerToken(token);
  if (controlToken !== undefined) {
    validateViewerToken(controlToken);
    if (controlToken === token) throw new TypeError('The control token is its own token: never the viewer token.');
  }
  const viewerDigest = digest(token), controlDigest = controlToken === undefined ? null : digest(controlToken);
  const capabilities = controlDigest ? Object.freeze({ fleets: true, commands: true, requests: CONTROL_KINDS }) : FLEET_PRESENTATION_CAPABILITIES;
  const view = fleet => {
    try { return read(fleet.directory, { fleetId: fleet.id, now: clock() }); }
    catch { return { schemaVersion: 1, fleetId: fleet.id, observedAt: new Date(clock()).toISOString(), state: 'unavailable', error: 'FLEET_UNAVAILABLE' }; }
  };
  const allow = controlDigest ? 'GET, POST' : 'GET';
  const server = http.createServer({ maxHeaderSize: 8192 }, async (request, response) => {
    try {
      const authorization = request.headers.authorization;
      const given = digest(typeof authorization === 'string' && /^Bearer [A-Za-z0-9_-]{32,256}$/.test(authorization) ? authorization.slice(7) : '');
      // Both comparisons always run, so the time taken says nothing about which token was close.
      const viewer = timingSafeEqual(viewerDigest, given), control = controlDigest ? timingSafeEqual(controlDigest, given) : false;
      if (!viewer && !control) return send(response, 401, { error: { code: 'UNAUTHORIZED' } });
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.search) return send(response, 400, { error: { code: 'INVALID_QUERY' } });
      const envelope = { schemaVersion: 1, observedAt: new Date(clock()).toISOString(), scope: 'cloud-lite-fleets', capabilities };
      const path = /^\/v1\/fleets(?:\/([^/]+)(?:\/requests(?:\/([^/]+))?)?)?$/.exec(url.pathname);
      const named = path?.[1] !== undefined, toRequests = /\/requests(\/|$)/.test(url.pathname);
      if (request.method === 'POST') {
        if (!controlDigest || !path || !named || !toRequests || path[2] !== undefined) return send(response, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, allow);
        if (!control) return send(response, 403, { error: { code: 'CONTROL_TOKEN_REQUIRED', message: 'Filing a request takes the control token; the viewer token only reads.' } });
      } else if (request.method !== 'GET') return send(response, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, allow);
      if (!path) return send(response, 404, { error: { code: 'NOT_FOUND' } });
      if (!named) return send(response, 200, { ...envelope, fleets: fleets.map(view) });
      const fleet = fleets.find(candidate => candidate.id === decodeURIComponent(path[1]));
      if (!fleet) return send(response, 404, { error: { code: 'FLEET_NOT_FOUND' } });
      if (!toRequests) return send(response, 200, { ...envelope, fleet: view(fleet) });
      if (!controlDigest) return send(response, 404, { error: { code: 'NOT_FOUND' } });
      if (request.method === 'GET') {
        if (path[2] === undefined || !REQUEST_ID.test(path[2])) return send(response, 404, { error: { code: 'REQUEST_NOT_FOUND' } });
        const found = readFleetOperatorRequest(fleet.directory, path[2]);
        return found ? send(response, 200, { ...envelope, fleetId: fleet.id, request: found }) : send(response, 404, { error: { code: 'REQUEST_NOT_FOUND' } });
      }
      if (!/^application\/json(\s*;|$)/i.test(request.headers['content-type'] ?? '')) return send(response, 415, { error: { code: 'JSON_REQUIRED', message: 'Send the request as application/json.' } });
      let operatorRequest;
      try {
        const body = await readBody(request);
        const plan = JSON.parse(readFileSync(join(fleet.directory, 'fleet.json'), 'utf8')).plan;
        operatorRequest = controlRequest(body, { plan });
      } catch (error) {
        if (error instanceof ControlRequestError) return send(response, error.code === 'BODY_TOO_LARGE' ? 413 : 400, { error: { code: error.code, message: error.message } });
        throw error;
      }
      // Sent twice with the same requestId: the first one stands.
      const known = operatorRequest.id && readFleetOperatorRequest(fleet.directory, operatorRequest.id);
      if (known) return send(response, 200, { ...envelope, fleetId: fleet.id, request: known });
      const id = requestFleetOperator(fleet.directory, operatorRequest);
      return send(response, 202, { ...envelope, fleetId: fleet.id, request: readFleetOperatorRequest(fleet.directory, id) });
    } catch {
      if (!response.headersSent) send(response, 503, { error: { code: 'FLEET_STATE_UNAVAILABLE' } });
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
