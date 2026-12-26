// Tiny local stand-in for the tile API, for exercising the Worker with `wrangler dev`.
// Not a real implementation of the service: it only mimics the contract the Worker depends on
// (bearer auth, ETag / If-None-Match, X-Tile-Freshness on tiles, JSON vs GeoJSON), plus the v2 list
// endpoints (streams, locations, clips) and the dedicated player playback endpoints under `/api/v2/player/*`.
//
//   node mock-origin/server.mjs
//   MOCK_PORT=8790 MOCK_TOKENS=local-dev-token,second-dev-token MOCK_FRESHNESS="max-age=30, stale-if-error=300" node mock-origin/server.mjs
//
// Admin endpoints (no auth, local use only):
//   POST /__admin/bump            change every tile's content (new ETag)
//   POST /__admin/mode?m=ok|500|429|slow|drop   simulate origin trouble
//   GET  /__admin/stats           request counts since start
//   POST /__admin/reset           reset counters, mode and version
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_PORT ?? 8790);
// Comma-separated list; MOCK_TOKEN is kept as a single-token alias. Each token is a different "player".
const tokens = (process.env.MOCK_TOKENS ?? process.env.MOCK_TOKEN ?? 'local-dev-token,second-dev-token').split(',').map((t) => t.trim()).filter(Boolean);
const PROJECT_UUID = '0b9f3c1e-7a52-4d0e-8f6b-3c2a1d4e5f60';
const freshness = process.env.MOCK_FRESHNESS ?? 'max-age=30, stale-if-error=300';
const slowMs = Number(process.env.MOCK_SLOW_MS ?? 8000);

const LIST = /^\/api\/v2\/(streams|locations|clips)$/;
const PLAYER_LIST = /^\/api\/v2\/player\/(streams|locations)$/;
const PLAYER_CONFIG = '/api/v2/player/config';
const LIVE = /^\/api\/v2\/player\/streams\/(status|[0-9a-f]{32}(\/dvr)?)$/;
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
  const playerListMatch = PLAYER_LIST.exec(url.pathname);
  const isConfig = url.pathname === PLAYER_CONFIG;
  const isLive = LIVE.test(url.pathname);
  const match = TILE.exec(url.pathname);
  if (req.method !== 'GET' || !(match || listMatch || playerListMatch || isConfig || isLive)) return send(res, 404, '{"status":404}', { 'Content-Type': 'application/problem+json' });

  stats.total++;
  const caller = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const playerIndex = tokens.indexOf(caller);
  if (playerIndex < 0) {
    stats.unauthorized++;
    return send(res, 401, '{"status":401}', { 'Content-Type': 'application/problem+json' });
  }

  if (mode === 'drop') return req.socket.destroy();
  if (mode === 'slow') await new Promise((r) => setTimeout(r, slowMs));
  if (mode === '500' || mode === '429') {
    stats.errors++;
    return send(res, Number(mode), `{"status":${mode}}`, { 'Content-Type': 'application/problem+json', ...(mode === '429' ? { 'Retry-After': '5' } : {}) });
  }

  // /api/v2/player/config is per token (one "player" per token), with `Cache-Control: private, max-age=60` and a strong ETag.
  if (isConfig) {
    const body = JSON.stringify({
      data: { player: { id: playerIndex + 1, name: `Player ${playerIndex + 1}` }, project_id: PROJECT_UUID, version, schema_version: 1, config: { theme: playerIndex ? 'dark' : 'mint' } },
    });
    const etag = etagFor(`${playerIndex}${body}`);
    const headers = { ETag: etag, 'Cache-Control': 'private, max-age=60', Vary: 'Authorization, Origin' };
    if ((req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, '')).includes(etag)) {
      stats.notModified304++;
      return send(res, 304, null, headers);
    }
    stats.ok200++;
    return send(res, 200, body, { ...headers, 'Content-Type': 'application/json' });
  }

  // Live reads: small bodies with an ETag, no cache lifetime (the Worker must not store them).
  if (isLive) {
    const body = JSON.stringify({ data: { status: 'online', urls: { hls: 'https://cdn.example/live.m3u8?sig=mock' }, version } });
    const etag = etagFor(body);
    if ((req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim()).includes(etag)) {
      stats.notModified304++;
      return send(res, 304, null, { ETag: etag });
    }
    stats.ok200++;
    return send(res, 200, body, { 'Content-Type': 'application/json', ETag: etag });
  }

  // Lists mimic the real v2 lists: no X-Tile-Freshness, strong ETag, `{data, meta}` body, GeoJSON only for
  // origin-mode streams via Accept, and uncacheable (no ETag) responses for include=syndicated / include=media.
  if (listMatch || playerListMatch) {
    const kind = (listMatch ?? playerListMatch)[1];
    const page = Number(url.searchParams.get('page') ?? 1);
    const per = Number(url.searchParams.get('results') ?? 50);
    const geo = Boolean(listMatch) && kind === 'streams' && (req.headers.accept ?? '').includes('application/geo+json');
    const items = Array.from({ length: 3 }, (_, i) => ({ id: i + 1 + (page - 1) * per, name: `${kind}-${i + 1}`, version }));
    const body = geo
      ? JSON.stringify({ type: 'FeatureCollection', features: [], meta: { current_page: page, per_page: per, total: 3, last_page: 1 } })
      : JSON.stringify({ data: items, meta: { current_page: page, per_page: per, total: 3, last_page: 1 } });
    const ctype = geo ? 'application/geo+json' : 'application/json';
    const uncacheable = url.searchParams.get('include')?.match(/syndicated|media/);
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
