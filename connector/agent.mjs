#!/usr/bin/env node
// PWIS Windows connector. Runs at sign-in (Startup shortcut, hidden window).
//
//   node agent.mjs                       run (config: %LOCALAPPDATA%\PWIS\agent.json)
//   node agent.mjs --check               heartbeat each link once, print status, exit
//   node agent.mjs --transcribe <file>   transcribe one audio file locally, print text
//   node agent.mjs --config <file>       use another agent.json
//
// Outbound only: HTTPS to each PWIS host with a per-device token. No port opens
// on the PC. Work and personal are separate links, separate tokens, separate
// allowlists and separate voice folders.

import { appendFile, rename, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadConfig } from './lib/config.js';
import { createGuard } from './lib/guard.js';
import { createLink, VERSION } from './lib/link.js';
import { createVoiceInbox, createWhisper } from './lib/whisper.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const defaultDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'PWIS');
const configFile = opt('--config') || path.join(defaultDir, 'agent.json');

let cfg;
try {
  cfg = await loadConfig(configFile);
} catch (e) {
  console.error(`[pwis-agent] not starting: ${e instanceof ConfigError ? e.message : e}`);
  process.exit(78);
}

async function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  process.stdout.write(line);
  try {
    const st = await stat(cfg.logFile).catch(() => null);
    if (st && st.size > 1024 * 1024) await rename(cfg.logFile, `${cfg.logFile}.old`);
    await appendFile(cfg.logFile, line);
  } catch { /* logging must never stop the agent */ }
}

const whisper = createWhisper(cfg.whisper);

if (args.includes('--transcribe')) {
  try { console.log(await whisper.transcribe(opt('--transcribe'))); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
}

const links = cfg.links.map((l) => {
  const guard = createGuard({ root: cfg.vaultRoot, profile: l.profile, read: l.read, write: l.write, backupDir: path.join(cfg.backupDir, l.profile) });
  const link = createLink({ profile: l.profile, url: l.url, token: l.token, guard, whisper, log, host: os.hostname() });
  const voice = l.voiceDir ? createVoiceInbox({ dir: l.voiceDir, whisper, post: link.postTranscript, log }) : null;
  return { ...l, link, voice };
});

if (args.includes('--check')) {
  let bad = 0;
  const ws = await whisper.status();
  console.log(`agent ${VERSION} · vault ${cfg.vaultRoot} · whisper ${ws.ready ? `ready (${ws.model})` : 'not set up'}`);
  for (const l of links) {
    try { const r = await l.link.heartbeat(); console.log(`${l.profile}: OK, ${l.url} sees device ${r.device}`); } catch (e) { bad++; console.log(`${l.profile}: FAILED, ${e.message}`); }
  }
  process.exit(bad ? 1 : 0);
}

await log(`agent ${VERSION} starting: ${links.map((l) => `${l.profile} -> ${l.url}`).join(', ')}`);
for (const l of links) {
  l.link.loop();
  if (l.voice) setInterval(() => l.voice.scan().catch((e) => log(`voice: ${e.message}`)), 5000);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('agent stopping'); process.exit(0); });
