export const API_CATALOG_LINK_HEADER =
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"';

export const API_CATALOG_HEADERS: Record<string, string> = {
  'Content-Type': 'application/linkset+json; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'Access-Control-Allow-Origin': '*',
  Link: API_CATALOG_LINK_HEADER,
};

export function buildApiCatalogPayload() {
  return {
    linkset: [
      {
        anchor: 'https://quoting.cartransport.au/',
        'service-desc': [
          {
            href: 'https://quoting.cartransport.au/openapi.json',
            type: 'application/vnd.oai.openapi+json',
            title: 'Cartransport Quote API OpenAPI description',
          },
          {
            href: 'https://quoting.cartransport.au/quote-capability.json',
            type: 'application/json',
            title: 'Cartransport Quote capability manifest',
          },
        ],
        'service-doc': [
          {
            href: 'https://cartransport.au/agents/',
            type: 'text/html',
            title: 'Cartransport Agent and API guide',
          },
          {
            href: 'https://quoting.cartransport.au/agents',
            type: 'text/html',
            title: 'Canonical quote-host API documentation',
          },
          {
            href: 'https://cartransport.au/llms.txt',
            type: 'text/plain',
            title: 'Cartransport LLMs guidance',
          },
        ],
        'service-meta': [
          {
            href: 'https://cartransport.au/.well-known/ai-catalog.json',
            type: 'application/json',
            title: 'Cartransport AI catalog',
          },
          {
            href: 'https://cartransport.au/.well-known/agent-skills/index.json',
            type: 'application/json',
            title: 'Cartransport Agent Skills index',
          },
        ],
      },
    ],
  };
}

export function createApiCatalogResponse(): Response {
  return new Response(`${JSON.stringify(buildApiCatalogPayload(), null, 2)}\n`, {
    headers: API_CATALOG_HEADERS,
  });
}
