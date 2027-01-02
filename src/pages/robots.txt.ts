export function GET() {
  // Canonical XML sitemap: https://cartransport.au/sitemap-index.xml
  const siteUrl = (import.meta.env.PUBLIC_SITE_URL || 'https://cartransport.au').replace(/\/$/, '');
  const renderedBody = `User-agent: *
Allow: /
Content-Signal: search=yes, ai-input=yes, ai-train=yes
Sitemap: ${siteUrl}/sitemap-index.xml

# AI crawlers and search agents may use these resources for customer-authorised quote discovery.
# API execution is documented at /agents/ and /openapi.json.
Allow: /agents/
Allow: /agents/examples/
Allow: /llms.txt
Allow: /.well-known/llms.txt
Allow: /index.md
Allow: /openapi.json
Allow: /quote-capability.json
Allow: /.well-known/api-catalog
Allow: /.well-known/api-catalog.json
Allow: /.well-known/ai-catalog.json
Allow: /.well-known/agent-skills/index.json
`;

  return new Response(renderedBody, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
    },
  });
}
