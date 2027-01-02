interface PagesContext {
  request: Request;
  next: () => Promise<Response>;
  env: {
    ASSETS: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    };
  };
}

// Mirrors netlify.toml force=true redirects (Cloudflare Pages _redirects does not
// override existing static files).
const FORCED_REDIRECTS: Record<string, string> = {
  '/.well-known/ai-plugin.json': 'https://quoting.cartransport.au/.well-known/ai-plugin.json',
  '/quote-capability.json': 'https://quoting.cartransport.au/quote-capability.json',
  '/.well-known/openapi.json': 'https://quoting.cartransport.au/.well-known/openapi.json',
  '/openapi.json': 'https://quoting.cartransport.au/openapi.json',
  '/interstate-car-transport-with-personal-items': '/services/interstate/',
  '/interstate-car-transport-with-personal-items/': '/services/interstate/',
  '/sitemap_index.xml': '/sitemap-index.xml',
  '/sitemap.xml': '/sitemap-index.xml',
  '/contact': '/contact/',
  '/contact-us': '/contact/',
  '/contact-us/': '/contact/',
  '/contact-page': '/contact/',
  '/contact-page/': '/contact/',
  '/contact-au': '/contact/',
  '/contact-au/': '/contact/',
};

const PERSONAL_ITEMS_PREFIX = '/interstate-car-transport-with-personal-items/';

function ensureVaryAccept(headers: Headers): void {
  const existing = headers.get('vary') || '';
  const tokens = existing
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (!tokens.some((token) => token.toLowerCase() === 'accept')) {
    tokens.unshift('Accept');
  }
  headers.set('Vary', tokens.join(', '));
}

function applyPagesDevNoindex(response: Response, isPagesDev: boolean, isHead: boolean): Response {
  if (!isPagesDev) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(isHead ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function redirectWithOptionalNoindex(
  location: string,
  status: 301 | 308,
  isPagesDev: boolean
): Response {
  const headers = new Headers({ Location: location });
  if (isPagesDev) {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
  }
  return new Response(null, { status, headers });
}

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request } = context;
  const url = new URL(request.url);
  const isHead = request.method === 'HEAD';
  const isPagesDev = url.hostname.endsWith('.pages.dev');

  // Keep *.pages.dev mirrors non-indexable in search engines while custom domains remain indexable.
  if (isPagesDev && url.pathname === '/robots.txt') {
    return new Response(isHead ? null : 'User-agent: *\nDisallow: /\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-store',
      },
    });
  }

  // Canonicalize www.cartransport.au -> apex cartransport.au (matches Netlify primary-domain behavior)
  if (url.hostname === 'www.cartransport.au') {
    const apexUrl = new URL(url.pathname + url.search, 'https://cartransport.au');
    return redirectWithOptionalNoindex(apexUrl.toString(), 301, isPagesDev);
  }

  // Serve /robots.txt unconditionally (no ETag / Last-Modified) on custom domains so
  // Cloudflare's edge cache cannot pin stale response headers (such as an older HSTS
  // max-age) across 304 Not Modified revalidations when public/_headers changes.
  if (
    !isPagesDev &&
    url.pathname === '/robots.txt' &&
    (request.method === 'GET' || request.method === 'HEAD')
  ) {
    const response = await context.env.ASSETS.fetch(
      new Request(new URL('/robots.txt', url.origin).toString(), {
        method: request.method,
      })
    );
    const headers = new Headers(response.headers);
    headers.delete('etag');
    headers.delete('last-modified');
    return new Response(isHead ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const forcedTarget = FORCED_REDIRECTS[url.pathname];
  if (forcedTarget) {
    const location = forcedTarget.startsWith('http')
      ? forcedTarget
      : new URL(forcedTarget, url.origin).toString();
    return redirectWithOptionalNoindex(location, 301, isPagesDev);
  }

  if (url.pathname.startsWith(PERSONAL_ITEMS_PREFIX)) {
    return redirectWithOptionalNoindex(
      new URL('/services/interstate/', url.origin).toString(),
      301,
      isPagesDev
    );
  }

  // Ported from netlify/edge-functions/markdown-negotiation.js
  if (url.pathname === '/') {
    const accept = (request.headers.get('accept') || '').toLowerCase();
    const response = accept.includes('text/markdown')
      ? await context.env.ASSETS.fetch(
          new Request(new URL('/index.md', url.origin).toString(), {
            method: request.method,
            headers: { Accept: 'text/markdown' },
          })
        )
      : await context.next();

    const headers = new Headers(response.headers);
    if (accept.includes('text/markdown')) {
      headers.set('Content-Type', 'text/markdown; charset=utf-8');
    }
    ensureVaryAccept(headers);
    if (isPagesDev) {
      headers.set('X-Robots-Tag', 'noindex, nofollow');
    }
    return new Response(isHead ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const response = await context.next();
  return applyPagesDevNoindex(response, isPagesDev, isHead);
}
