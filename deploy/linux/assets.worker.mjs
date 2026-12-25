/** Serve only inventoried release assets; native disk listings are never public. */
const HASHED_ASSET = /^app\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const NO_STORE_HEADERS = { 'cache-control': 'no-store' };
const ALLOWED_TYPES = new Set([
  'text/html; charset=utf-8', 'text/css; charset=utf-8', 'text/javascript; charset=utf-8',
  'application/json', 'image/svg+xml', 'image/png', 'image/webp', 'image/jpeg', 'audio/mpeg',
  'font/woff2', 'application/octet-stream',
]);
let cachedRaw = '';
let cachedInventory = null;
function readInventory(raw) {
  if (raw !== cachedRaw || cachedInventory === null) {
    cachedInventory = JSON.parse(raw);
    cachedRaw = raw;
  }
  return cachedInventory;
}
function etagMatches(header, etag) {
  if (!header) return false;
  return header.split(',').some((part) => {
    const token = part.trim().replace(/^W\//, '');
    return token === '*' || token === etag;
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: NO_STORE_HEADERS });
    }
    const path = new URL(request.url).pathname;
    const inventory = readInventory(env.ASSET_INDEX_JSON);
    let file = path.slice(1);
    if (!file) file = 'index.html';
    const directInventoried = Object.hasOwn(inventory, file);
    if (!directInventoried) {
      if (!request.headers.get('accept')?.includes('text/html')) {
        return new Response(null, { status: 404, headers: NO_STORE_HEADERS });
      }
      file = 'index.html';
    }
    const metadata = inventory[file];
    if (!metadata || !ALLOWED_TYPES.has(metadata.contentType)) {
      return new Response(null, { status: 503, headers: NO_STORE_HEADERS });
    }
    const etag = '"' + metadata.sha256 + '"';
    const isImmutableHashedAsset =
      directInventoried &&
      HASHED_ASSET.test(file) &&
      metadata.contentType !== 'text/html; charset=utf-8';
    const cacheControl = isImmutableHashedAsset ? IMMUTABLE_CACHE_CONTROL : 'no-store';
    if (etagMatches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          'cache-control': cacheControl,
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const response = await env.FILES.fetch(new Request('http://release.invalid/' + file, {
      method: request.method,
    }));
    if (!response.ok) {
      return new Response(null, { status: 503, headers: NO_STORE_HEADERS });
    }
    const headers = new Headers(response.headers);
    headers.set('content-type', metadata.contentType);
    headers.set('x-content-type-options', 'nosniff');
    headers.set('etag', etag);
    headers.set(
      'cache-control',
      response.status === 200 ? cacheControl : 'no-store',
    );
    return new Response(response.body, { status: response.status, headers });
  },
};
