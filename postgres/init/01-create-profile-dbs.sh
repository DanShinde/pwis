#!/bin/sh
# Runs once, on first start with an empty data volume.
# One role + one database per profile; each role can connect only to its own database.
set -eu

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname postgres \
  -v work_pw="$PWIS_WORK_DB_PASSWORD" \
  -v personal_pw="$PWIS_PERSONAL_DB_PASSWORD" <<'SQL'
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;

CREATE ROLE pwis_work LOGIN PASSWORD :'work_pw';
CREATE ROLE pwis_personal LOGIN PASSWORD :'personal_pw';

CREATE DATABASE pwis_work OWNER pwis_work;
CREATE DATABASE pwis_personal OWNER pwis_personal;

REVOKE ALL ON DATABASE pwis_work FROM PUBLIC;
REVOKE ALL ON DATABASE pwis_personal FROM PUBLIC;
GRANT CONNECT ON DATABASE pwis_work TO pwis_work;
GRANT CONNECT ON DATABASE pwis_personal TO pwis_personal;
SQL

# pgvector (bundled in the pgvector/pgvector image) needs a superuser to install.
for db in pwis_work pwis_personal; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" \
    -c 'CREATE EXTENSION IF NOT EXISTS vector;'
done
