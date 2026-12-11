// agent.json (in %LOCALAPPDATA%\PWIS by default). Fail-closed: anything missing
// or unsafe stops the agent with a plain reason. Example: agent.example.json.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

export class ConfigError extends Error {}

const DEFAULTS = {
  work: { read: ['*'], write: ['08-AI'] },
  personal: { read: ['Personal'], write: ['Personal'] },
};

export async function loadConfig(file) {
  let raw;
  try { raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { throw new ConfigError(`cannot read ${file}: ${e.message}`); }
  const dir = path.dirname(file);
  const vaultRoot = String(raw.vaultRoot || '');
  if (!path.isAbsolute(vaultRoot)) throw new ConfigError('vaultRoot must be an absolute path, e.g. E:\\Vault\\MyVault');
  if (!Array.isArray(raw.links) || !raw.links.length) throw new ConfigError('links: add at least one (work and/or personal)');
  const seen = new Set();
  const links = [];
  for (const l of raw.links) {
    const profile = String(l.profile || '');
    if (!DEFAULTS[profile]) throw new ConfigError('each link needs profile "work" or "personal"');
    if (seen.has(profile)) throw new ConfigError(`two links for ${profile}`);
    seen.add(profile);
    const url = String(l.url || '').replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new ConfigError(`${profile}: url must be the host's https address`);
    const tokenFile = path.resolve(dir, String(l.tokenFile || `${profile}.token`));
    let token;
    try { token = (await readFile(tokenFile, 'utf8')).trim(); } catch { throw new ConfigError(`${profile}: token file ${tokenFile} missing (add the device on the approvals page)`); }
    if (!token.startsWith(`pwisd_${profile}_`)) throw new ConfigError(`${profile}: the token in ${tokenFile} is not a ${profile} device token`);
    const list = (v, d) => (Array.isArray(v) ? v.map(String) : d);
    links.push({
      profile, url, token,
      read: list(l.read, DEFAULTS[profile].read),
      write: list(l.write, DEFAULTS[profile].write),
      voiceDir: l.voiceDir ? String(l.voiceDir) : '',
    });
  }
  const w = raw.whisper || {};
  return {
    vaultRoot,
    dataDir: dir,
    backupDir: path.join(dir, 'backups'),
    logFile: path.join(dir, 'agent.log'),
    whisper: { exe: String(w.exe || ''), model: String(w.model || ''), language: String(w.language || 'auto'), threads: Number(w.threads) || 4, ffmpeg: String(w.ffmpeg || '') },
    links,
  };
}
