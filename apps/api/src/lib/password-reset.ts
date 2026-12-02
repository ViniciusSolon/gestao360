import type { Client } from '../db/db.js';
import { newToken, sha256 } from './crypto.js';

export const SELF_RESET_TTL_MS = 60 * 60 * 1000;        // "Esqueci minha senha": 1 hora
export const ADMIN_RESET_TTL_MS = 24 * 60 * 60 * 1000;  // link gerado pelo administrador: 24 horas

/**
 * Cria um link de nova senha (uso único). Links anteriores ainda não usados da mesma
 * pessoa deixam de valer — só o mais recente funciona.
 * Roda com o contexto da empresa da pessoa (RLS).
 */
export async function issuePasswordReset(
  c: Client, appUrl: string,
  p: { tenantId: string; userId: string; createdBy: string | null; ttlMs: number },
) {
  await c.query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [p.userId]);
  const token = newToken();
  const expiresAt = new Date(Date.now() + p.ttlMs);
  await c.query(
    'INSERT INTO password_resets (tenant_id, user_id, token_hash, expires_at, created_by) VALUES ($1, $2, $3, $4, $5)',
    [p.tenantId, p.userId, sha256(token), expiresAt, p.createdBy],
  );
  return { url: `${appUrl}/redefinir-senha?token=${encodeURIComponent(token)}`, expiresAt };
}
