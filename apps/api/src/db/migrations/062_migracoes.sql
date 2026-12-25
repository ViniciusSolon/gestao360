-- Migrações (Lever Gestão › Migrações): importação de planilhas (.xlsx/.csv) no modelo Lever.
--
-- Uma importação chega em lotes; `processed` é quantas linhas já foram tratadas, e o lote seguinte
-- só é aceito começando exatamente ali (reenvio do mesmo lote não importa de novo).
-- As linhas que falharam ficam guardadas com os valores originais e o motivo: viram a planilha
-- de correção, que pode ser baixada de novo a qualquer momento.

CREATE TABLE data_imports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  kind        text NOT NULL CHECK (kind IN ('clientes', 'produtos', 'financas', 'centros', 'categorias', 'inventario')),
  file_name   text NOT NULL CHECK (length(btrim(file_name)) BETWEEN 1 AND 200),
  total       integer NOT NULL CHECK (total BETWEEN 1 AND 5000),
  processed   integer NOT NULL DEFAULT 0,
  imported    integer NOT NULL DEFAULT 0 CHECK (imported >= 0),
  skipped     integer NOT NULL DEFAULT 0 CHECK (skipped >= 0),
  failed      integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done')),
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK (processed BETWEEN 0 AND total AND imported + skipped + failed = processed),
  CHECK ((status = 'done') = (finished_at IS NOT NULL)),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX data_imports_recent_idx ON data_imports (tenant_id, created_at DESC);

CREATE TABLE data_import_errors (
  tenant_id uuid NOT NULL,
  import_id uuid NOT NULL,
  line      integer NOT NULL CHECK (line BETWEEN 2 AND 1000000),
  message   text NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  data      jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND pg_column_size(data) <= 65536),
  PRIMARY KEY (tenant_id, import_id, line),
  FOREIGN KEY (tenant_id, import_id) REFERENCES data_imports (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE data_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_import_errors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_imports TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY tenant_isolation ON data_import_errors TO g360_app
  USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
-- Importar e ver importações: gerente para cima (as linhas guardam dados de clientes e financeiro)
CREATE POLICY managers_only ON data_imports AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager')) WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));
CREATE POLICY managers_only ON data_import_errors AS RESTRICTIVE TO g360_app
  USING (app_current_role() IN ('owner', 'admin', 'manager')) WITH CHECK (app_current_role() IN ('owner', 'admin', 'manager'));

GRANT SELECT, INSERT ON data_imports TO g360_app;
GRANT UPDATE (processed, imported, skipped, failed, status, finished_at) ON data_imports TO g360_app;
-- Erros: só acrescenta (é o registro do que não entrou)
GRANT SELECT, INSERT ON data_import_errors TO g360_app;
GRANT SELECT ON data_imports, data_import_errors TO g360_platform;
