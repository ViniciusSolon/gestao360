import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { inject } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const trash = async (tenantId: string, table?: string) => (await t.db.platform.query(
  `SELECT table_name, record_id, data, deleted_by, deleted_role FROM deleted_records
    WHERE tenant_id = $1 AND ($2::text IS NULL OR table_name = $2) ORDER BY id`, [tenantId, table ?? null],
)).rows;

/**
 * Tabelas com tenant_id que ficam FORA da lixeira de propósito (técnicas ou passageiras).
 * Tabela nova de dados do cliente precisa do gatilho archive_on_delete (ou entrar aqui, com motivo).
 */
const FORA_DA_LIXEIRA = [
  'ai_usage', 'audit_log', 'automation_logs', 'automation_runs', 'billing_operations', 'idempotency_keys',
  'invites', 'jobs', 'notifications', 'password_resets', 'prospect_usage', 'role_access', 'sessions', 'tenant_counters',
];

describe('Lixeira (exclusão lógica)', () => {
  it('lead apagado some da tela, mas fica guardado com quem apagou; etiquetas em cascata também', async () => {
    const s = await signup(t.app);
    const mgr = await addMember(t.app, s, 'manager');
    const lead = await createLead(t.app, s, { name: 'Lead que será apagado', email: 'contato@exemplo.com' });
    const tag = (await call(t.app, s, 'POST', '/api/tags', { name: 'Quente', color: '#ff0000' })).json();
    expect((await call(t.app, s, 'PUT', `/api/leads/${lead.id}/tags`, { tagIds: [tag.id] })).statusCode).toBe(200);

    const r = await call(t.app, mgr, 'DELETE', `/api/leads/${lead.id}`);
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect((await call(t.app, s, 'GET', `/api/leads/${lead.id}`)).statusCode).toBe(404);

    const [row] = await trash(s.tenantId, 'leads');
    expect(row).toMatchObject({ record_id: lead.id, deleted_by: mgr.userId, deleted_role: 'manager' });
    expect(row.data).toMatchObject({ id: lead.id, name: 'Lead que será apagado', email: 'contato@exemplo.com' });
    // a ligação com a etiqueta saiu em cascata e também foi guardada
    expect((await trash(s.tenantId, 'lead_tags'))[0].data).toMatchObject({ lead_id: lead.id, tag_id: tag.id });
  });

  it('dá para recriar com o mesmo nome (a regra de nome único continua valendo só para o que está ativo)', async () => {
    const s = await signup(t.app);
    const tag = (await call(t.app, s, 'POST', '/api/tags', { name: 'VIP', color: '#00aa00' })).json();
    expect((await call(t.app, s, 'DELETE', `/api/tags/${tag.id}`)).statusCode).toBeLessThan(300);
    expect((await call(t.app, s, 'POST', '/api/tags', { name: 'VIP', color: '#00aa00' })).statusCode).toBe(201);
    expect((await call(t.app, s, 'GET', '/api/tags')).json()).toHaveLength(1);
    expect(await trash(s.tenantId, 'tags')).toHaveLength(1);
  });

  it('segredos não vão para a lixeira (token do número de WhatsApp)', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const n = (await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label: 'Vendas', phoneNumberId: '509777700001', accessToken: 'EAAG-segredo-meta-123456' })).json();
    const n2 = (await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label: 'Suporte', phoneNumberId: '509777700002', accessToken: 'EAAG-segredo-meta-123456' })).json();
    expect((await call(t.app, s, 'POST', `/api/whatsapp/numbers/${n2.id}/disconnect`)).statusCode).toBeLessThan(300);
    const del = await call(t.app, s, 'DELETE', `/api/whatsapp/numbers/${n2.id}`);
    expect(del.statusCode, del.body).toBeLessThan(300);
    const [row] = await trash(s.tenantId, 'wa_numbers');
    expect(row.data).toMatchObject({ id: n2.id, label: 'Suporte' });
    for (const k of ['secret_enc', 'evo_key_enc', 'evo_token_hash', 'pin_enc']) expect(row.data).not.toHaveProperty(k);
    expect(JSON.stringify(row.data)).not.toContain('EAAG');
    expect(n.id).toBeTruthy();
  });

  it('o app das empresas não lê nem mexe na lixeira', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    await call(t.app, s, 'DELETE', `/api/leads/${lead.id}`);
    const auth = { tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any;
    await expect(t.db.withAuth(auth, (c) => c.query('SELECT * FROM deleted_records'))).rejects.toThrow(/permission denied/);
    await expect(t.db.withAuth(auth, (c) => c.query('DELETE FROM deleted_records'))).rejects.toThrow(/permission denied/);
    await expect(t.db.platform.query('DELETE FROM deleted_records')).rejects.toThrow(/permission denied/);
    expect(await trash(s.tenantId, 'leads')).toHaveLength(1);
  });

  it('toda tabela de dados das empresas está na lixeira (ou na lista das que ficam de fora)', async () => {
    const owner = new pg.Client({ connectionString: inject('dbUrls').owner });
    await owner.connect();
    try {
      const { rows } = await owner.query(
        `SELECT c.relname AS t, EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'archive_on_delete') AS archived
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
            AND c.relname <> 'deleted_records'`,
      );
      const missing = rows.filter((r) => !r.archived && !FORA_DA_LIXEIRA.includes(r.t)).map((r) => r.t);
      expect(missing, 'tabelas sem lixeira: adicione o gatilho archive_on_delete numa migration').toEqual([]);
      const wrong = rows.filter((r) => r.archived && FORA_DA_LIXEIRA.includes(r.t)).map((r) => r.t);
      expect(wrong).toEqual([]);

      // Nenhuma coluna com cara de segredo vai para a lixeira: tem de estar nos argumentos do gatilho
      const secrets = await owner.query(
        `SELECT c.relname AS t, a.attname AS col, encode(g.tgargs, 'hex') AS args
           FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE g.tgname = 'archive_on_delete'
            AND (a.attname ~ '(_enc|_hash|password|secret)$' OR a.attname ~ '(^|_)token($|_)')`,
      );
      const argsOf = (hex: string) => Buffer.from(hex, 'hex').toString('utf8').split('\0').filter(Boolean);
      const leaked = secrets.rows.filter((r) => !argsOf(r.args).includes(r.col)).map((r) => `${r.t}.${r.col}`);
      expect(leaked, 'colunas secretas indo para a lixeira').toEqual([]);
      expect(secrets.rows.map((r) => `${r.t}.${r.col}`)).toContain('tenant_fiscal.token_prod_enc');
    } finally {
      await owner.end();
    }
  });
});
