// Reconstructed 2026-12-29: the deployed Pages Function source was not
// exposed by the dashboard. This proxy is inferred from the Worker code
// (worker/index.mjs), which expects:
//   X-Arena-Origin    - the Pages site origin (required, same-origin check)
//   X-Arena-Client-IP - client IP for rate limiting
//   X-Arena-Secure    - "1" when the site is served over HTTPS (cookie flags)
//   X-Arena-Preview   - "1" on preview deployments (hub hosting flag)
// It forwards /api/* to the ARENA_API service binding (Worker xingyun-baye-api
// in production, xingyun-baye-api-preview in preview).
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  const headers = new Headers(request.headers);
  headers.set('X-Arena-Origin', url.origin);
  headers.set('X-Arena-Client-IP', request.headers.get('CF-Connecting-IP') || 'local');
  headers.set('X-Arena-Secure', url.protocol === 'https:' ? '1' : '0');
  // Preview deployments live on *.pages.dev subdomains other than the
  // production project domain; the binding already points at the preview
  // Worker there, this header only affects the hub "hosting" flag.
  const isPreview = url.hostname.endsWith('.pages.dev') &&
    url.hostname !== 'xingyun-baye.pages.dev';
  headers.set('X-Arena-Preview', isPreview ? '1' : '0');

  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return env.ARENA_API.fetch(new Request(url.toString(), init));
}
