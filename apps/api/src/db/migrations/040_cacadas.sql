-- 040_cacadas.sql — Caçadas ao vivo (prospecção de negócios locais pela API oficial do Google Places)
--
--  * prospect_settings: a chave do Google de CADA empresa, cadastrada pela equipe da plataforma
--    (painel admin). Fica cifrada (como os tokens dos canais); a empresa nunca a vê.
--    daily_limit limita as chamadas ao Google por dia; cost_per_1000_cents é a estimativa de
--    custo usada no painel para repassar o valor depois (não muda nenhum preço da Lever 360).
--  * prospect_usage: chamadas ao Google por empresa e por dia (base do repasse e do limite).
--  * prospect_hunts / prospect_sweeps / prospect_places: a caçada, cada varredura (cidade inteira
--    ou um bairro) e os lugares encontrados. Os lugares chegam aos poucos (o worker faz uma
--    chamada por vez) e a tela busca os novos a cada segundo.
--  * geo_bairros_cache: bairros de cada cidade vindos do OpenStreetMap (dado público, sem empresa).
--
-- Só cria tabelas novas; não altera nem apaga nada existente.

CREATE TABLE prospect_settings (
  tenant_id           uuid PRIMARY KEY REFERENCES tenants(id),
  enabled             boolean NOT NULL DEFAULT false,
  secret_enc          text,
  secret_hint         text,
  daily_limit         integer NOT NULL DEFAULT 300 CHECK (daily_limit BETWEEN 0 AND 100000),
  cost_per_1000_cents integer NOT NULL DEFAULT 3500 CHECK (cost_per_1000_cents BETWEEN 0 AND 1000000),
  updated_by          uuid REFERENCES platform_admins(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE prospect_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prospect_settings TO g360_app
  USING (tenant_id = app_current_tenant());
-- A empresa só LÊ (a API usa a chave sem nunca devolvê-la); quem grava é a plataforma
GRANT SELECT ON prospect_settings TO g360_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON prospect_settings TO g360_platform;

CREATE TABLE prospect_usage (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  day       date NOT NULL,
  requests  integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
  places    integer NOT NULL DEFAULT 0 CHECK (places >= 0),
  PRIMARY KEY (tenant_id, day)
);
ALTER TABLE prospect_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prospect_usage TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON prospect_usage TO g360_app;
GRANT SELECT, INSERT, UPDATE ON prospect_usage TO g360_platform;

CREATE TABLE prospect_hunts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  created_by    uuid,
  query         text NOT NULL CHECK (length(query) BETWEEN 2 AND 120),
  city          text NOT NULL CHECK (length(city) BETWEEN 2 AND 160),
  center_lat    double precision NOT NULL CHECK (center_lat BETWEEN -90 AND 90),
  center_lon    double precision NOT NULL CHECK (center_lon BETWEEN -180 AND 180),
  mode          text NOT NULL CHECK (mode IN ('cidade', 'bairros')),
  status        text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'canceled', 'failed', 'limit')),
  sweeps_total  integer NOT NULL DEFAULT 0,
  sweeps_done   integer NOT NULL DEFAULT 0,
  places_found  integer NOT NULL DEFAULT 0,
  requests      integer NOT NULL DEFAULT 0,
  error         text CHECK (error IS NULL OR length(error) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX prospect_hunts_tenant_idx ON prospect_hunts (tenant_id, created_at DESC);
ALTER TABLE prospect_hunts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prospect_hunts TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, UPDATE ON prospect_hunts TO g360_app;
GRANT SELECT, INSERT, UPDATE ON prospect_hunts TO g360_platform;

CREATE TABLE prospect_sweeps (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  hunt_id     uuid NOT NULL,
  idx         integer NOT NULL CHECK (idx >= 0),
  label       text CHECK (label IS NULL OR length(label) <= 160),
  -- retângulo da busca (o Google só devolve lugares dentro dele)
  south       double precision NOT NULL, west double precision NOT NULL,
  north       double precision NOT NULL, east double precision NOT NULL,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  pages       integer NOT NULL DEFAULT 0,
  next_token  text,
  found       integer NOT NULL DEFAULT 0,
  error       text CHECK (error IS NULL OR length(error) <= 500),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, idx),
  FOREIGN KEY (tenant_id, hunt_id) REFERENCES prospect_hunts (tenant_id, id)
);
ALTER TABLE prospect_sweeps ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prospect_sweeps TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON prospect_sweeps TO g360_app;
GRANT SELECT, INSERT, UPDATE ON prospect_sweeps TO g360_platform;

CREATE TABLE prospect_places (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  hunt_id     uuid NOT NULL,
  sweep_idx   integer,
  place_id    text NOT NULL CHECK (length(place_id) <= 300),
  name        text NOT NULL CHECK (length(name) <= 300),
  category    text CHECK (category IS NULL OR length(category) <= 120),
  phone       text CHECK (phone IS NULL OR length(phone) <= 40),
  website     text CHECK (website IS NULL OR length(website) <= 500),
  address     text CHECK (address IS NULL OR length(address) <= 500),
  bairro      text CHECK (bairro IS NULL OR length(bairro) <= 160),
  lat         double precision NOT NULL,
  lon         double precision NOT NULL,
  rating      numeric(2,1),
  reviews     integer,
  maps_url    text CHECK (maps_url IS NULL OR length(maps_url) <= 500),
  lead_id     uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, place_id),
  FOREIGN KEY (tenant_id, hunt_id) REFERENCES prospect_hunts (tenant_id, id),
  FOREIGN KEY (tenant_id, lead_id) REFERENCES leads (tenant_id, id) ON DELETE SET NULL (lead_id)
);
CREATE INDEX prospect_places_hunt_idx ON prospect_places (hunt_id, id);
ALTER TABLE prospect_places ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON prospect_places TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT ON prospect_places TO g360_app;
GRANT UPDATE (lead_id) ON prospect_places TO g360_app;
GRANT SELECT, INSERT, UPDATE ON prospect_places TO g360_platform;
GRANT USAGE ON SEQUENCE prospect_places_id_seq TO g360_platform;

CREATE TABLE geo_bairros_cache (
  city_key   text PRIMARY KEY CHECK (length(city_key) <= 200),
  items      jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON geo_bairros_cache TO g360_app;
