import type { Client } from '../db/db.js';

/** Escolhas do gestor para o Atendimento (migration 026). Sem linha = padrão. */
export interface AttendanceSettings { autoAssign: boolean; emailPerSeller: boolean }
export const ATTENDANCE_DEFAULTS: AttendanceSettings = { autoAssign: true, emailPerSeller: true };

export async function loadAttendanceSettings(c: Client, tenantId: string): Promise<AttendanceSettings> {
  const r = (await c.query('SELECT auto_assign, email_per_seller FROM attendance_settings WHERE tenant_id = $1', [tenantId])).rows[0];
  return r ? { autoAssign: r.auto_assign, emailPerSeller: r.email_per_seller } : { ...ATTENDANCE_DEFAULTS };
}

/** Domínio de um e-mail (minúsculo). */
export const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/**
 * Remetente de um e-mail enviado por uma pessoa: com "e-mail por vendedor" ligado e o e-mail
 * de login dela no MESMO domínio do e-mail da empresa (o domínio verificado no provedor),
 * sai como "Nome <email-dela>"; senão, sai pelo e-mail da empresa com o nome da pessoa.
 */
export function senderFor(company: { fromEmail: string; fromName: string }, user: { name: string; email: string } | null, perSeller: boolean) {
  const clean = (s: string) => s.replace(/[<>"\r\n]/g, '').trim().slice(0, 80);
  if (!user) return { fromEmail: company.fromEmail, fromName: company.fromName };
  if (perSeller && domainOf(user.email) === domainOf(company.fromEmail)) return { fromEmail: user.email.toLowerCase(), fromName: clean(user.name) || company.fromName };
  return { fromEmail: company.fromEmail, fromName: `${clean(user.name)} · ${clean(company.fromName)}`.slice(0, 80) };
}
