// Settings for ONE profile's vault search service, read from the environment.
// Fail-closed: anything missing stops the service with a plain reason.

export class ConfigError extends Error {}

export const PROVIDERS = {
  // build.nvidia.com, same free key as the chat model. 1024 of its 2048 dims (Matryoshka).
  nvidia: { model: 'nvidia/nemotron-3.5-embed-1b', key: 'NVIDIA_API_KEY' },
  // Cloudflare Workers AI (free 10k neurons/day). bge-m3 also gives 1024 dims.
  cloudflare: { model: '@cf/baai/bge-m3', key: 'CLOUDFLARE_API_TOKEN' },
};
export const DIMS = 1024; // vault_chunks.embedding (db/migrations/002)

export function loadConfig(env) {
  const profile = String(env.PWIS_PROFILE || '');
  if (profile !== 'work' && profile !== 'personal') throw new ConfigError('PWIS_PROFILE must be work or personal');
  if (!env.DATABASE_URL) throw new ConfigError('DATABASE_URL is not set: vault search needs this profile\'s Neon database');
  const apiKey = String(env.SEARCH_API_KEY || '');
  if (apiKey.length < 32) throw new ConfigError('SEARCH_API_KEY must be 32+ random characters (the deploy makes one on the host)');

  const provider = String(env.EMBED_PROVIDER || 'nvidia');
  const p = PROVIDERS[provider];
  if (!p) throw new ConfigError(`EMBED_PROVIDER must be one of: ${Object.keys(PROVIDERS).join(', ')}`);
  const embedKey = String(env[p.key] || '');
  if (!embedKey) throw new ConfigError(`${p.key} is not set (needed by EMBED_PROVIDER=${provider})`);
  if (provider === 'cloudflare' && !env.CLOUDFLARE_ACCOUNT_ID) throw new ConfigError('CLOUDFLARE_ACCOUNT_ID is not set');

  return {
    profile,
    databaseUrl: String(env.DATABASE_URL),
    apiKey,
    provider,
    model: String(env.EMBED_MODEL || p.model),
    embedKey,
    cloudflareAccount: String(env.CLOUDFLARE_ACCOUNT_ID || ''),
    vaultDir: env.VAULT_DIR || '/vault',
    exclude: String(env.SEARCH_EXCLUDE || env.MCP_EXCLUDE || '').split(',').map((s) => s.trim()).filter(Boolean),
    indexMinutes: Math.max(0, Number(env.SEARCH_INDEX_MINUTES ?? 15) || 0),
    gitCredentials: env.SEARCH_GIT_CREDENTIALS || '',
    git: env.SEARCH_GIT !== 'off',
    port: Number(env.PORT || 8660),
  };
}
