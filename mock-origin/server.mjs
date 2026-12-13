// Tiny local stand-in for the tile API, for exercising the Worker with `wrangler dev`.
// Not a real implementation of the service: it only mimics the contract the Worker depends on
// (bearer auth, ETag / If-None-Match, X-Tile-Freshness, JSON vs GeoJSON).
//
//   node mock-origin/server.mjs
//   MOCK_PORT=8790 MOCK_TOKEN=local-dev-token MOCK_FRESHNESS="max-age=30, stale-if-error=300" node mock-origin/server.mjs
//
// Admin endpoints (no auth, local use only):
//   POST /__admin/bump            change every tile's content (new ETag)
//   POST /__admin/mode?m=ok|500|429|slow|drop   simulate origin trouble
//   GET  /__admin/stats           request counts since start
//   POST /__admin/reset           reset counters, mode and version
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_PORT ?? 8790);
const token = process.env.MOCK_TOKEN ?? 'local-dev-token';
const freshness = process.env.MOCK_FRESHNESS ?? 'max-age=30, stale-if-error=300';
const slowMs = Number(process.env.MOCK_SLOW_MS ?? 8000);

const TILE = /^\/api\/v2\/(streams|locations)\/tiles\/(\d+)\/(\d+)\/(\d+)$/;

let version = 1;
let mode = 'ok';
const stats = { total: 0, ok200: 0, notModified304: 0, unauthorized: 0, errors: 0 };

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, headers);
  res.end(body);
};

function tileBody(kind, z, x, y, format) {
  const feature = { id: `${kind}-${z}-${x}-${y}`, lat: 40 + Number(y) / 100, lon: -100 + Number(x) / 100 };
  if (format === 'geojson') {
    return JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [feature.lon, feature.lat] }, properties: { id: feature.id, version } }],
    });
  }
  return JSON.stringify({ results: [{ ...feature, version }], meta: { tile: { z: Number(z), x: Number(x), y: Number(y) } } });
}

const etagFor = (body) => `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://mock.local');

  if (url.pathname.startsWith('/__admin/')) {
    if (url.pathname === '/__admin/bump') version++;
    else if (url.pathname === '/__admin/mode') mode = url.searchParams.get('m') ?? 'ok';
    else if (url.pathname === '/__admin/reset') {
      version = 1;
      mode = 'ok';
      Object.keys(stats).forEach((k) => (stats[k] = 0));
    }
    return send(res, 200, JSON.stringify({ version, mode, stats }), { 'Content-Type': 'application/json' });
  }

  const match = TILE.exec(url.pathname);
  if (req.method !== 'GET' || !match) return send(res, 404, '{"status":404}', { 'Content-Type': 'application/problem+json' });

  stats.total++;
  if (req.headers.authorization !== `Bearer ${token}`) {
    stats.unauthorized++;
    return send(res, 401, '{"status":401}', { 'Content-Type': 'application/problem+json' });
  }

  if (mode === 'drop') return req.socket.destroy();
  if (mode === 'slow') await new Promise((r) => setTimeout(r, slowMs));
  if (mode === '500' || mode === '429') {
    stats.errors++;
    return send(res, Number(mode), `{"status":${mode}}`, { 'Content-Type': 'application/problem+json', ...(mode === '429' ? { 'Retry-After': '5' } : {}) });
  }

  const [, kind, z, x, y] = match;
  const format = url.searchParams.get('format') === 'geojson' ? 'geojson' : 'json';
  const body = tileBody(kind, z, x, y, format);
  const etag = etagFor(body);
  const common = { ETag: etag, 'X-Tile-Freshness': freshness, 'Cache-Control': 'private, no-cache', Vary: 'Authorization, Accept, Accept-Encoding' };

  const inm = (req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
  if (inm.includes(etag)) {
    stats.notModified304++;
    return send(res, 304, null, common);
  }
  stats.ok200++;
  send(res, 200, body, { ...common, 'Content-Type': format === 'geojson' ? 'application/geo+json' : 'application/json' });
}).listen(port, '127.0.0.1', () => console.log(`mock origin listening on http://127.0.0.1:${port}`));
