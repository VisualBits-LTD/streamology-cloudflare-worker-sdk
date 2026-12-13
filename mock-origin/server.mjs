// Tiny local stand-in for the tile API, for exercising the Worker with `wrangler dev`.
// Not a real implementation of the service: it only mimics the contract the Worker depends on
// (bearer auth, ETag / If-None-Match, X-Tile-Freshness on tiles, JSON vs GeoJSON), plus the v2 list
// endpoints (streams, locations, clips) and the player document.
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

const LIST = /^\/api\/v2\/(streams|locations|clips)$/;
const PLAYER = '/api/v2/player';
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

  const listMatch = LIST.exec(url.pathname);
  const isPlayer = url.pathname === PLAYER;
  const match = TILE.exec(url.pathname);
  if (req.method !== 'GET' || !(match || listMatch || isPlayer)) return send(res, 404, '{"status":404}', { 'Content-Type': 'application/problem+json' });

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

  // Lists mimic the real v2 lists: no X-Tile-Freshness, strong ETag, `{data, meta}` body, GeoJSON only for
  // streams via Accept, and uncacheable (no ETag) responses for include=syndicated / include=media.
  if (listMatch || isPlayer) {
    const kind = isPlayer ? 'player' : listMatch[1];
    const page = Number(url.searchParams.get('page') ?? 1);
    const per = Number(url.searchParams.get('results') ?? 50);
    const geo = kind === 'streams' && (req.headers.accept ?? '').includes('application/geo+json');
    const items = Array.from({ length: 3 }, (_, i) => ({ id: i + 1 + (page - 1) * per, name: `${kind}-${i + 1}`, version }));
    const body = isPlayer
      ? JSON.stringify({ data: { default_layout_id: null, token: null, has_token: false, version } })
      : geo
        ? JSON.stringify({ type: 'FeatureCollection', features: [], meta: { current_page: page, per_page: per, total: 3, last_page: 1 } })
        : JSON.stringify({ data: items, meta: { current_page: page, per_page: per, total: 3, last_page: 1 } });
    const ctype = geo ? 'application/geo+json' : 'application/json';
    const uncacheable = isPlayer || url.searchParams.get('include')?.match(/syndicated|media/);
    const vary = { Vary: 'Authorization, Accept, Accept-Encoding' };
    if (uncacheable) {
      stats.ok200++;
      return send(res, 200, body, { 'Content-Type': ctype, 'Cache-Control': 'private, no-store', ...vary });
    }
    const etag = etagFor(`${ctype}${url.search}${body}`);
    const headers = { ETag: etag, 'Cache-Control': 'private, no-cache', ...vary };
    const inm = (req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (inm.includes(etag)) {
      stats.notModified304++;
      return send(res, 304, null, headers);
    }
    stats.ok200++;
    return send(res, 200, body, { ...headers, 'Content-Type': ctype });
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
