-- PWIS schema, applied to EACH profile database (Neon project or local DB).
-- Idempotent: safe to run again. Apply with scripts/db-migrate.sh.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Vault chunks and their embeddings. Provider and model are stored per row so a
-- provider switch is detectable (Obsitant lesson: a silent switch broke search).
CREATE TABLE IF NOT EXISTS vault_chunks (
  id          bigserial PRIMARY KEY,
  path        text        NOT NULL,
  chunk_index int         NOT NULL,
  content     text        NOT NULL,
  sha256      text        NOT NULL,
  provider    text        NOT NULL,   -- e.g. cloudflare
  model       text        NOT NULL,   -- e.g. @cf/baai/bge-base-en-v1.5
  embedding   vector(768) NOT NULL,   -- 1024 since 002_vault_search
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (path, chunk_index)
);

CREATE INDEX IF NOT EXISTS vault_chunks_embedding_hnsw
  ON vault_chunks USING hnsw (embedding vector_cosine_ops);

INSERT INTO schema_migrations (version) VALUES ('001_init') ON CONFLICT DO NOTHING;
