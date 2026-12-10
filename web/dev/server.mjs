// Local dev server for ONE profile: serves web/public through the same handler
// the Cloudflare Pages middleware uses (lib/app.js). Sign-in is skipped unless
// --real-auth is given; only this file can skip it.
//
//   node dev/server.mjs --profile work --port 8787 --hermes-url http://127.0.0.1:8642 --hermes-key dev-work-key

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRequest } from '../lib/app.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function opt(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : process.env[name.toUpperCase().replace(/-/g, '_')] ?? fallback;
}

const port = Number(opt('port', 8787));
const env = {
  PWIS_PROFILE: opt('profile', 'work'),
  HERMES_URL: opt('hermes-url', 'http://127.0.0.1:8642'),
  HERMES_API_KEY: opt('hermes-key', 'dev-work-key'),
  OTHER_PROFILE_URL: opt('other', ''),
  GROQ_API_KEY: opt('groq-key', ''),
  GROQ_BASE_URL: opt('groq-url', ''),
};
// --real-auth uses the password + code sign-in with the WEB_* values below
// instead of skipping it (to try the sign-in page locally).
const realAuth = process.argv.includes('--real-auth');
Object.assign(env, {
  WEB_PASSWORD_HASH: opt('web-password-hash', ''),
  WEB_TOTP_SECRET: opt('web-totp-secret', ''),
  WEB_SESSION_SECRET: opt('web-session-secret', ''),
});

async function serveStatic(pathname) {
  let rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  if (!extname(rel)) rel += '.html'; // like Pages: /login serves login.html
  const file = normalize(join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC.endsWith(sep) ? PUBLIC : PUBLIC + sep)) return new Response('Not found', { status: 404 });
  try {
    const data = await readFile(file);
    return new Response(data, { headers: { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' } });
  } catch {
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
}

const server = http.createServer(async (req, res) => {
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const url = `http://${req.headers.host}${req.url}`;
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const request = new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).filter(([, v]) => typeof v === 'string'),
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? 'half' : undefined,
    signal: ac.signal,
  });
  let response;
  try {
    response = await handleRequest(request, env, () => serveStatic(new URL(url).pathname), { devUser: !realAuth });
  } catch (err) {
    console.error(err);
    response = new Response('Server error', { status: 500 });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return res.end();
  try {
    for await (const chunk of response.body) {
      if (res.destroyed) break;
      res.write(chunk);
    }
  } catch { /* client went away */ }
  res.end();
});

server.listen(port, '127.0.0.1', () => {
  console.log(`pwis-${env.PWIS_PROFILE} web on http://localhost:${port} -> ${env.HERMES_URL} (${realAuth ? 'real sign-in' : 'sign-in skipped'})`);
});
