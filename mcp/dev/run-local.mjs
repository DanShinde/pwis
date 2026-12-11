// Local try-out: node dev/run-local.mjs [vault-dir]
// Serves a work connector on http://localhost:8650 with password "dev" and a
// fixed authenticator secret (printed). Never use these values on a host.

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../../web/public/js/otp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let vault = process.argv[2];
if (!vault) {
  vault = await mkdtemp(path.join(tmpdir(), 'pwis-demo-vault-'));
  const files = {
    '01-Daily/2026-12-11.md': '---\ntype: daily\n---\n# Friday\n\n- [ ] Review FAT checklist 📅 2026-12-11 ⏫\n',
    '02-Projects/Demo Line.md': '---\ntype: project\n---\n# Demo Line\n\nConveyor commissioning notes.\n\n- [ ] Order spare sensor 📅 2026-12-18\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(vault, rel)), { recursive: true });
    await writeFile(path.join(vault, rel), text);
  }
}
const TOTP = 'JBSWY3DPEHPK3PXPJBSWY3DP';
const env = {
  ...process.env,
  PWIS_PROFILE: 'work',
  MCP_PUBLIC_URL: 'http://localhost:8650',
  MCP_PASSWORD_HASH: await hashPassword('dev', new Uint8Array(16), 10000),
  MCP_TOTP_SECRET: TOTP,
  MCP_TOKEN_SECRET: 'dev-only-'.padEnd(40, 'x'),
  VAULT_DIR: vault,
  MCP_DATA_DIR: path.join(vault, '.pwis-mcp-dev'),
  MCP_GIT: 'off',
};
console.log(`vault: ${vault}\npassword: dev\nauthenticator secret: ${TOTP}`);
spawn(process.execPath, [path.join(here, '..', 'server.mjs')], { env, stdio: 'inherit' });
