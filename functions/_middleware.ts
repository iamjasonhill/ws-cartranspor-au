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
// override existing static files such as dist/contact/index.html).
const FORCED_REDIRECTS: Record<string, string> = {
  '/.well-known/ai-plugin.json': 'https://quoting.cartransport.au/.well-known/ai-plugin.json',
  '/quote-capability.json': 'https://quoting.cartransport.au/quote-capability.json',
  '/.well-known/openapi.json': 'https://quoting.cartransport.au/.well-known/openapi.json',
  '/openapi.json': 'https://quoting.cartransport.au/openapi.json',
  '/interstate-car-transport-with-personal-items': '/services/interstate/',
  '/interstate-car-transport-with-personal-items/': '/services/interstate/',
  '/sitemap_index.xml': '/sitemap-index.xml',
  '/sitemap.xml': '/sitemap-index.xml',
  '/contact': 'https://quoting.cartransport.au/contact',
  '/contact/': 'https://quoting.cartransport.au/contact',
  '/contact-us': 'https://quoting.cartransport.au/contact',
  '/contact-us/': 'https://quoting.cartransport.au/contact',
  '/contact-page': 'https://quoting.cartransport.au/contact',
  '/contact-page/': 'https://quoting.cartransport.au/contact',
  '/contact-au': 'https://quoting.cartransport.au/contact',
  '/contact-au/': 'https://quoting.cartransport.au/contact',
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

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request } = context;
  const url = new URL(request.url);

  // Canonicalize www.cartransport.au -> apex cartransport.au (matches Netlify primary-domain behavior)
  if (url.hostname === 'www.cartransport.au') {
    const apexUrl = new URL(url.pathname + url.search, 'https://cartransport.au');
    return Response.redirect(apexUrl.toString(), 301);
  }

  const forcedTarget = FORCED_REDIRECTS[url.pathname];
  if (forcedTarget) {
    const location = forcedTarget.startsWith('http')
      ? forcedTarget
      : new URL(forcedTarget, url.origin).toString();
    return Response.redirect(location, 301);
  }

  if (url.pathname.startsWith(PERSONAL_ITEMS_PREFIX)) {
    return Response.redirect(new URL('/services/interstate/', url.origin).toString(), 301);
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
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  return context.next();
}
