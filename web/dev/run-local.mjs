// Starts both profiles locally, each with its own mock Hermes and its own origin:
//   work      http://localhost:8787  -> mock hermes-work      :8642
//   personal  http://localhost:8788  -> mock hermes-personal  :8643
// Different ports are different origins, so storage and the service worker are
// separate, as they are on the two real Pages projects.
//
//   npm run dev                       (both)
//   npm run dev -- --only work        (one)

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const P = {
  work: { web: 8787, hermes: 8642, key: 'dev-work-key', groq: 'dev-groq-work' },
  personal: { web: 8788, hermes: 8643, key: 'dev-personal-key', groq: 'dev-groq-personal' },
};

const kids = [];
function run(file, args) {
  const child = spawn(process.execPath, [`${dir}${file}`, ...args], { stdio: 'inherit' });
  kids.push(child);
}

for (const [name, p] of Object.entries(P)) {
  if (only && only !== name) continue;
  const other = name === 'work' ? P.personal : P.work;
  run('mock-hermes.mjs', ['--port', p.hermes, '--key', p.key, '--profile', name, '--groq-key', p.groq].map(String));
  run('server.mjs', [
    '--profile', name, '--port', p.web,
    '--hermes-url', `http://127.0.0.1:${p.hermes}`, '--hermes-key', p.key,
    '--groq-url', `http://127.0.0.1:${p.hermes}/openai/v1`, '--groq-key', p.groq,
    '--other', only ? '' : `http://localhost:${other.web}`,
  ].map(String));
}

const stop = () => { for (const k of kids) k.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
