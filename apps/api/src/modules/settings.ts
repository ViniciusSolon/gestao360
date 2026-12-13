import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { audit } from '../lib/limits.js';
import { guard } from './common.js';
import { loadAttendanceSettings } from '../lib/attendance.js';

export interface InactivityRules {
  attentionDays: number; riskDays: number; criticalDays: number;
  countCall: boolean; countEmail: boolean; countMeeting: boolean; countTask: boolean; countWhatsapp: boolean;
}
export const DEFAULT_RULES: InactivityRules = {
  attentionDays: 7, riskDays: 14, criticalDays: 30,
  countCall: true, countEmail: true, countMeeting: true, countTask: false, countWhatsapp: true,
};

/** Regras da empresa da sessão (padrão se nunca foram salvas). */
export async function loadInactivityRules(c: Client): Promise<InactivityRules> {
  const r = (await c.query('SELECT * FROM inactivity_rules LIMIT 1')).rows[0];
  if (!r) return DEFAULT_RULES;
  return {
    attentionDays: r.attention_days, riskDays: r.risk_days, criticalDays: r.critical_days,
    countCall: r.count_call, countEmail: r.count_email, countMeeting: r.count_meeting, countTask: r.count_task, countWhatsapp: r.count_whatsapp,
  };
}

/** Tipos de atividade que contam como contato de verdade. */
export function contactTypes(r: InactivityRules): string[] {
  // Visita conta junto com reunião ("reunião ou visita")
  return [r.countCall && 'call', r.countEmail && 'email', r.countMeeting && 'meeting', r.countMeeting && 'visit', r.countTask && 'task', r.countWhatsapp && 'whatsapp'].filter(Boolean) as string[];
}

/**
 * SQL do último contato de um lead (alias `l`): atividade de um tipo que conta, concluída;
 * reunião conta já ao ser agendada; resposta enviada pelo WhatsApp conta se "whatsapp" estiver marcado;
 * e-mail enviado pela caixa de e-mail do Atendimento conta se "email" estiver marcado.
 * Abrir o card ou editar dados NÃO conta.
 * Usa o parâmetro $N (text[]) com os tipos.
 */
export const lastContactSql = (n: number) => `GREATEST((
  SELECT max(GREATEST(act.done_at, CASE WHEN act.type = 'meeting' THEN act.created_at END))
    FROM activities act
   WHERE act.lead_id = l.id AND act.type = ANY($${n}::text[]) AND (act.done_at IS NOT NULL OR act.type = 'meeting')), (
  SELECT max(m.created_at) FROM wa_messages m JOIN wa_conversations w ON w.id = m.conversation_id
   WHERE w.lead_id = l.id AND m.direction = 'out' AND m.status <> 'failed' AND 'whatsapp' = ANY($${n}::text[])), (
  SELECT max(em.created_at) FROM email_messages em JOIN email_conversations ec ON ec.id = em.conversation_id
   WHERE ec.lead_id = l.id AND em.direction = 'out' AND em.status <> 'failed' AND 'email' = ANY($${n}::text[])))`;

/** Nível de inatividade de um lead em aberto. */
export function inactivityOf(r: InactivityRules, lead: { status: string; created_at: string | Date; last_contact_at: string | Date | null }, now = new Date()) {
  if (lead.status !== 'open') return { level: null, days: null };
  const since = new Date(lead.last_contact_at ?? lead.created_at);
  const days = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 86400000));
  const level = days >= r.criticalDays ? 'critical' : days >= r.riskDays ? 'risk' : days >= r.attentionDays ? 'attention' : 'ok';
  return { level, days };
}

const rulesBody = z.object({
  attentionDays: z.number().int().min(1).max(365),
  riskDays: z.number().int().min(1).max(365),
  criticalDays: z.number().int().min(1).max(365),
  countCall: z.boolean(), countEmail: z.boolean(), countMeeting: z.boolean(), countTask: z.boolean(), countWhatsapp: z.boolean(),
}).refine((b) => b.attentionDays < b.riskDays && b.riskDays < b.criticalDays, { message: 'Os prazos precisam crescer: Atenção < Em risco < Crítico' })
  .refine((b) => b.countCall || b.countEmail || b.countMeeting || b.countTask || b.countWhatsapp, { message: 'Marque pelo menos um tipo de contato' });

export async function settingsRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/settings/inactivity', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, (c) => loadInactivityRules(c));
  });

  app.put('/settings/inactivity', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const b = rulesBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO inactivity_rules (tenant_id, attention_days, risk_days, critical_days, count_call, count_email, count_meeting, count_task, count_whatsapp, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (tenant_id) DO UPDATE SET attention_days = EXCLUDED.attention_days, risk_days = EXCLUDED.risk_days, critical_days = EXCLUDED.critical_days,
           count_call = EXCLUDED.count_call, count_email = EXCLUDED.count_email, count_meeting = EXCLUDED.count_meeting, count_task = EXCLUDED.count_task,
           count_whatsapp = EXCLUDED.count_whatsapp, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.attentionDays, b.riskDays, b.criticalDays, b.countCall, b.countEmail, b.countMeeting, b.countTask, b.countWhatsapp, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'settings.inactivity', metadata: b, ip: req.ip });
      return loadInactivityRules(c);
    });
  });

  /** Atendimento (WhatsApp e e-mail): rodízio automático e e-mail de cada vendedor. Todos leem; gerente ou acima altera. */
  app.get('/settings/attendance', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, (c) => loadAttendanceSettings(c, a.tenantId));
  });

  app.put('/settings/attendance', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const b = z.object({ autoAssign: z.boolean(), emailPerSeller: z.boolean() }).strict().parse(req.body);
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO attendance_settings (tenant_id, auto_assign, email_per_seller, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET auto_assign = EXCLUDED.auto_assign, email_per_seller = EXCLUDED.email_per_seller,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.autoAssign, b.emailPerSeller, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'settings.attendance', metadata: b, ip: req.ip });
      return loadAttendanceSettings(c, a.tenantId);
    });
  });
}
