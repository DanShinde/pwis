// Settings for ONE profile's connector, read from the environment. Fail-closed:
// anything missing or unsafe stops the server with a plain reason.

const TITLES = { work: 'PWIS Work', personal: 'PWIS Personal' };

export class ConfigError extends Error {}

export function loadConfig(env) {
  const profile = String(env.PWIS_PROFILE || '');
  if (!TITLES[profile]) throw new ConfigError('PWIS_PROFILE must be work or personal');
  if (profile === 'personal' && env.MCP_PERSONAL_OPT_IN !== 'yes') {
    throw new ConfigError('The personal connector is off by default. Set MCP_PERSONAL_OPT_IN=yes on the personal host to turn it on.');
  }

  let base = String(env.MCP_PUBLIC_URL || '').replace(/\/+$/, '');
  if (!base && env.PWIS_DOMAIN) base = `https://${env.PWIS_DOMAIN}`;
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    throw new ConfigError('PWIS_DOMAIN (or MCP_PUBLIC_URL) must give the public https origin, e.g. work.example.com');
  }

  const passwordHash = String(env.MCP_PASSWORD_HASH || '');
  const totpSecret = String(env.MCP_TOTP_SECRET || '').replace(/\s/g, '');
  const tokenSecret = String(env.MCP_TOKEN_SECRET || '');
  if (!passwordHash.startsWith('pbkdf2-sha256$')) throw new ConfigError('MCP_PASSWORD_HASH missing (make one on the web app /setup page)');
  if (!/^[A-Z2-7=]{16,}$/i.test(totpSecret)) throw new ConfigError('MCP_TOTP_SECRET missing or not base32');
  if (tokenSecret.length < 32) throw new ConfigError('MCP_TOKEN_SECRET must be 32+ random characters (openssl rand -hex 32)');

  const writes = env.MCP_WRITES === 'off' ? 'off' : 'propose';
  // Work: captures go to that day's daily note Work Log (MyVault rule; 08-AI is the
  // machine side, for AI research and generated content only). Personal: its inbox note.
  const defaultInbox = profile === 'work' ? 'daily' : 'Personal/PWIS Inbox.md';
  const inboxPath = String(env.MCP_INBOX_PATH || defaultInbox).replace(/^\/+/, '');
  if (inboxPath === 'daily' && profile !== 'work') throw new ConfigError('MCP_INBOX_PATH=daily is for the work profile');
  if (inboxPath !== 'daily' && (!inboxPath.endsWith('.md') || inboxPath.includes('..'))) throw new ConfigError('MCP_INBOX_PATH must be "daily" or a vault-relative .md path');

  return {
    profile,
    title: TITLES[profile],
    base,
    resource: `${base}/mcp`,
    passwordHash,
    totpSecret,
    tokenSecret,
    writes,
    inboxPath,
    vaultDir: env.VAULT_DIR || '/vault',
    dataDir: env.MCP_DATA_DIR || '/data',
    gitCredentials: env.MCP_GIT_CREDENTIALS || '',
    git: env.MCP_GIT !== 'off',
    exclude: String(env.MCP_EXCLUDE || '').split(',').map((s) => s.trim()).filter(Boolean),
    extraRedirects: String(env.MCP_EXTRA_REDIRECTS || '').split(',').map((s) => s.trim()).filter((s) => s.startsWith('https://')),
    // Hosts allowed to serve Client ID Metadata Documents ("Claude's published identity").
    cimdHosts: String(env.MCP_CIMD_HOSTS || 'claude.ai').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    pullMinutes: Math.max(0, Number(env.MCP_PULL_MINUTES ?? 10) || 0),
    port: Number(env.PORT || 8650),
    // Vault search service on this host (search/): meaning + keyword. Empty = keyword only.
    searchUrl: /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(String(env.SEARCH_URL || '').replace(/\/+$/, '')) ? String(env.SEARCH_URL).replace(/\/+$/, '') : '',
    searchKey: String(env.SEARCH_API_KEY || ''),
    // Windows connector (Dan's PC dials out with a per-device token). MCP_DEVICES=off hides it.
    devices: env.MCP_DEVICES !== 'off',
    // Web app data API (/webapi/*): the web app's server side sends this profile's
    // HERMES_API_KEY. Empty or short = the API answers 401 to everything.
    webApiKey: String(env.WEB_API_KEY || ''),
  };
}
