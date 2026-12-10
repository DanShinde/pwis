// Cloudflare Pages middleware: runs for every request to this Pages project
// (static files too), so nothing is served before sign-in is checked.
import { handleRequest } from '../lib/app.js';

export const onRequest = (ctx) => handleRequest(ctx.request, ctx.env, () => ctx.next());
