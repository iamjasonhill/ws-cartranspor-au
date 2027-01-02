import type { APIRoute } from 'astro';
import { createLlmsTxtResponse } from '../../lib/llms';

export const GET: APIRoute = () => createLlmsTxtResponse();
