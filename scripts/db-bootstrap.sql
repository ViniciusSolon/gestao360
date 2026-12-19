-- Cria os papéis e o banco. Rode como superusuário do Postgres:
--   psql "$SUPERUSER_URL" -v db=gestao360 -v owner_pw="..." -v app_pw="..." -v platform_pw="..." -f scripts/db-bootstrap.sql
-- As senhas NÃO têm valor padrão: devem vir do seu cofre de segredos.
SELECT format('CREATE ROLE g360_owner LOGIN PASSWORD %L', :'owner_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'g360_owner') \gexec
SELECT format('CREATE ROLE g360_app LOGIN NOBYPASSRLS PASSWORD %L', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'g360_app') \gexec
SELECT format('CREATE ROLE g360_platform LOGIN BYPASSRLS PASSWORD %L', :'platform_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'g360_platform') \gexec
SELECT format('CREATE DATABASE %I OWNER g360_owner', :'db')
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec

-- WhatsApp não oficial (EvolutionAPI): papel e banco PRÓPRIOS, só se a senha foi definida
-- (EVOLUTION_DB_PASSWORD no .env). Ele não recebe nenhum acesso às tabelas da Lever, e os
-- papéis da Lever não conectam no banco dele.
SELECT format('CREATE ROLE evolution LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L', :'evo_pw')
  WHERE :'evo_pw' <> '' AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'evolution') \gexec
SELECT format('ALTER ROLE evolution PASSWORD %L', :'evo_pw')
  WHERE :'evo_pw' <> '' AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'evolution') \gexec
SELECT 'CREATE DATABASE evolution OWNER evolution'
  WHERE :'evo_pw' <> '' AND NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'evolution') \gexec
SELECT 'REVOKE CONNECT ON DATABASE evolution FROM PUBLIC'
  WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = 'evolution') \gexec
