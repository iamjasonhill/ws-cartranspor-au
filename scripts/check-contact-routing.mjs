import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const canonicalContactUrl = 'https://cartransport.au/contact/';
const onDomainContactPath = '/contact/';
const offDomainContactUrl = 'https://quoting.cartransport.au/contact';
const read = (path) => readFileSync(resolve(root, path), 'utf8');
const netlify = read('netlify.toml');
const cfRedirects = read('public/_redirects');
const cfMiddleware = read('functions/_middleware.ts');

if (/from\s*=\s*"\/contact\/"/.test(netlify)) {
  throw new Error('netlify.toml must not redirect /contact/');
}
if (/^\/contact\/\s+/m.test(cfRedirects)) {
  throw new Error('public/_redirects must not redirect /contact/');
}
if (/['"]\/contact\/['"]\s*:/.test(cfMiddleware)) {
  throw new Error('functions/_middleware.ts must not redirect /contact/');
}

const requiredAliases = [
  '/contact',
  '/contact-us',
  '/contact-us/',
  '/contact-page',
  '/contact-page/',
  '/contact-au',
  '/contact-au/',
];

for (const source of requiredAliases) {
  const redirectBlock = `[[redirects]]
  from = "${source}"
  to = "${onDomainContactPath}"
  status = 301
  force = true`;
  if (!netlify.includes(redirectBlock)) {
    throw new Error(`netlify.toml: ${source} must return HTTP 301 to ${onDomainContactPath}`);
  }
  const cfRule = new RegExp(
    `^${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+/contact/\\s+301$`,
    'm'
  );
  if (!cfRule.test(cfRedirects)) {
    throw new Error(`public/_redirects: ${source} must return HTTP 301 to ${onDomainContactPath}`);
  }
  const mwRule = new RegExp(`'${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}':\\s*'/contact/'`);
  if (!mwRule.test(cfMiddleware)) {
    throw new Error(`functions/_middleware.ts: ${source} must redirect to ${onDomainContactPath}`);
  }
}

for (const [label, contents] of [
  ['netlify.toml', netlify],
  ['public/_redirects', cfRedirects],
  ['functions/_middleware.ts', cfMiddleware],
]) {
  if (contents.includes(offDomainContactUrl)) {
    throw new Error(`${label} must not redirect contact routes to ${offDomainContactUrl}`);
  }
}

const contactPage = read('src/pages/contact.astro');
if (
  !contactPage.includes('Layout') ||
  /noindex/i.test(contactPage) ||
  /http-equiv=["']refresh["']/i.test(contactPage) ||
  /<link[^>]+rel=["']canonical["'][^>]+quoting\.cartransport\.au/i.test(contactPage)
) {
  throw new Error(
    'src/pages/contact.astro must render an indexable on-domain contact page via Layout'
  );
}

const astroConfig = read('astro.config.mjs');
if (astroConfig.includes("'/contact/'")) {
  throw new Error('astro.config.mjs must not exclude /contact/ from the sitemap');
}

const collectFiles = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? collectFiles(path) : [path];
  });
const prohibitedDirectLinkOrEmail =
  /href=["'](?:tel:|mailto:)|mailto:|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const prohibitedAustralianPhone =
  /(?:^|\D)(?:(?:\+?61\s*(?:2|3|7|8)|0[2378])(?:[\s()-]*\d){8}|(?:\+?61\s*4|04)(?:[\s-]*\d){8}|(?:1300|1800)(?:[\s-]*\d){6}|13(?:[\s-]*\d){4})(?!\d)/;
const prohibitedPlaceholderPhone = /\b(?:1300|1800|13)(?:[\s-]*X){3,6}\b/i;

const scanPublicText = (directory, label) => {
  for (const path of collectFiles(directory)) {
    if (!/\.(?:astro|html?|json|txt|xml|svg|ts|js|css|md)$/i.test(path)) continue;
    const rawContents = readFileSync(path, 'utf8')
      .replaceAll('customer@example.com', '')
      .replaceAll('0400000000', '');
    const contents = path.replaceAll('\\', '/').endsWith('/.well-known/security.txt')
      ? rawContents.replace(/^Contact: mailto:security@movinghome\.com\.au\r?$/gm, '')
      : rawContents;
    const phoneContents = path.endsWith('.css')
      ? [...contents.matchAll(/content\s*:\s*([^;}]+)/gi)].map((match) => match[1]).join(' ')
      : contents;
    if (
      prohibitedDirectLinkOrEmail.test(contents) ||
      prohibitedAustralianPhone.test(phoneContents) ||
      prohibitedPlaceholderPhone.test(phoneContents)
    ) {
      throw new Error(`${path} contains a ${label} direct contact channel`);
    }
  }
};

scanPublicText(resolve(root, 'src'), 'source');
scanPublicText(resolve(root, 'public'), 'deployable');
scanPublicText(resolve(root, 'brand'), 'brand handoff');

const brandHandoff = JSON.parse(read('brand/moveroo-subdomain.json'));
if (
  brandHandoff.behavior?.show_phone_publicly !== false ||
  brandHandoff.behavior?.show_email_publicly !== false ||
  brandHandoff.behavior?.prefer_contact_page_over_direct_contact !== true ||
  Object.values(brandHandoff.contact ?? {}).some((value) => value !== null)
) {
  throw new Error('The quote-subdomain brand handoff must remain portal-only');
}

if (process.argv.includes('--dist')) {
  scanPublicText(resolve(root, 'dist'), 'rendered');
  const distContactHtml = read('dist/contact/index.html');
  if (!distContactHtml.includes(`<link rel="canonical" href="${canonicalContactUrl}">`)) {
    throw new Error(`dist/contact/index.html must declare self-canonical ${canonicalContactUrl}`);
  }
  if (/noindex/i.test(distContactHtml)) {
    throw new Error('dist/contact/index.html must not contain noindex');
  }
  if (/http-equiv=["']refresh["']/i.test(distContactHtml)) {
    throw new Error('dist/contact/index.html must not contain a meta refresh');
  }
  const sitemapXml = collectFiles(resolve(root, 'dist'))
    .filter((path) => path.split('/').at(-1)?.startsWith('sitemap') && path.endsWith('.xml'))
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');
  if (!sitemapXml.includes(`<loc>${canonicalContactUrl}</loc>`)) {
    throw new Error(`${canonicalContactUrl} must appear in generated sitemaps`);
  }
}

console.log('Contact routing contract is valid.');
