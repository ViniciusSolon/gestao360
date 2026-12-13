import type { Deps } from '../deps.js';
import { dueAutoTasks, nineAmSP, todaySP } from '../lib/carteira.js';

/**
 * Automações da Carteira (worker, de hora em hora; idempotente e seguro com N workers):
 *  - cria as tarefas do ciclo que já devem existir hoje (D-5, D-1, em risco, 60 dias),
 *    sempre para o dono do cliente; a chave única (auto_key) impede duplicar;
 *  - cria o pós-venda (3 dias após a compra) das compras recentes que ainda não têm;
 *  - remove tarefas automáticas AINDA ABERTAS de ciclos que já acabaram (o cliente
 *    comprou de novo): eram lembretes do sistema e ficaram sem sentido.
 * Clientes sem dono ou com 90+ dias sem comprar não recebem tarefas.
 */
export async function runCarteiraAutomations(deps: Deps, now = new Date()) {
  const today = todaySP(now);
  return deps.db.withPlatform(async (c) => {
    const rows = (await c.query(
      `SELECT cu.id, cu.tenant_id, cu.name, cu.owner_id, cu.cycle_days, last.last_on
         FROM customers cu
         JOIN users u ON u.id = cu.owner_id AND u.active
         JOIN LATERAL (SELECT max(purchased_on)::text AS last_on FROM customer_purchases p WHERE p.customer_id = cu.id) last ON true
        WHERE last.last_on IS NOT NULL AND last.last_on::date > $1::date - 95`,
      [today],
    )).rows as { id: string; tenant_id: string; name: string; owner_id: string; cycle_days: number; last_on: string }[];
    let created = 0;
    for (const r of rows) {
      for (const t of dueAutoTasks(r.id, r.name, r.last_on, r.cycle_days, today)) {
        const ins = await c.query(
          `INSERT INTO activities (tenant_id, customer_id, type, title, notes, due_at, assigned_to, created_by, auto_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8)
           ON CONFLICT (tenant_id, auto_key) WHERE auto_key IS NOT NULL DO NOTHING`,
          [r.tenant_id, r.id, t.type, t.title.slice(0, 200), t.notes, nineAmSP(t.dueOn), r.owner_id, t.key],
        );
        created += ins.rowCount ?? 0;
      }
    }
    // Pós-venda de compras dos últimos 7 dias (cobre proposta aceita e planilha)
    const pos = await c.query(
      `INSERT INTO activities (tenant_id, customer_id, type, title, notes, due_at, assigned_to, created_by, auto_key)
       SELECT p.tenant_id, cu.id, 'task', left('Carteira: pós-venda — ' || cu.name, 200),
              'Chegou tudo certo? Produto em uso? Alguma falta? Já combine a próxima compra prevista.',
              ((p.purchased_on + 3)::text || 'T12:00:00Z')::timestamptz, cu.owner_id, cu.owner_id, 'cart:pos:' || p.id
         FROM customer_purchases p
         JOIN customers cu ON cu.id = p.customer_id
         JOIN users u ON u.id = cu.owner_id AND u.active
        WHERE p.purchased_on >= $1::date - 7
       ON CONFLICT (tenant_id, auto_key) WHERE auto_key IS NOT NULL DO NOTHING`,
      [today],
    );
    created += pos.rowCount ?? 0;
    // Ciclo encerrado por nova compra: some com os lembretes abertos do ciclo antigo
    const stale = await c.query(
      `DELETE FROM activities act
        USING (SELECT customer_id, max(purchased_on)::text AS last_on FROM customer_purchases GROUP BY customer_id) last
        WHERE act.customer_id = last.customer_id
          AND act.done_at IS NULL
          AND act.auto_key LIKE 'cart:' || act.customer_id || ':%'
          AND split_part(act.auto_key, ':', 3) <> last.last_on`,
    );
    return { created, removed: stale.rowCount ?? 0, checked: rows.length };
  });
}
