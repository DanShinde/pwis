-- Vault search (search/): 1024-dim vectors. The embedding model is NVIDIA
-- nemotron-3.5-embed-1b (or Cloudflare bge-m3), both 1024 dims; 001 made 768.
-- Idempotent. The table only holds derived data, so changing the size empties it
-- and the search service re-indexes the vault on its next pass.

DO $$
BEGIN
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
      WHERE attrelid = 'vault_chunks'::regclass AND attname = 'embedding') <> 'vector(1024)' THEN
    DROP INDEX IF EXISTS vault_chunks_embedding_hnsw;
    TRUNCATE vault_chunks;
    ALTER TABLE vault_chunks ALTER COLUMN embedding TYPE vector(1024);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS vault_chunks_embedding_hnsw
  ON vault_chunks USING hnsw (embedding vector_cosine_ops);

INSERT INTO schema_migrations (version) VALUES ('002_vault_search') ON CONFLICT DO NOTHING;
