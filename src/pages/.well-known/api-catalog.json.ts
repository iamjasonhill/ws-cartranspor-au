import type { APIRoute } from 'astro';
import { createApiCatalogResponse } from '../../lib/api-catalog';

export const GET: APIRoute = () => createApiCatalogResponse();
