import type { Deps } from '../deps.js';
import { openSecret } from '../lib/secretbox.js';
import { ProviderError } from './providers.js';
import { addrList, ensureConversation, htmlToText, MAX_HTML, MAX_TEXT, parseAddress, storeInbound } from './email-inbox.js';
import type { FetchedMail, MailboxConfig } from './mailbox.js';

/**
 * Leitura das caixas próprias (migration 029). Roda no worker (papel da plataforma).
 *
 *  - Reserva até N caixas com FOR UPDATE SKIP LOCKED + sync_locked_until: dois workers
 *    nunca leem a mesma caixa ao mesmo tempo, e uma leitura que travou libera em 5 min.
 *  - Caixa ok: lê a cada ~1 min. Caixa com erro (senha trocada etc.): tenta a cada 15 min.
 *  - Cada e-mail é gravado na sua própria transação; o ponto de leitura (último UID) só
 *    avança até o último e-mail gravado com sucesso.
 *  - Não vira conversa: e-mail da própria caixa, de colegas da empresa, listas/newsletters
 *    e respostas automáticas.
 *  - Caixa do vendedor: a conversa nova fica com ele. Caixa de marketing: dono do lead,
 *    senão o rodízio do Atendimento.
 */

export interface MailboxRow {
  id: string; tenant_id: string; kind: 'seller' | 'marketing'; user_id: string | null; email: string; display_name: string;
  imap_host: string; imap_port: number; smtp_host: string; smtp_port: number; username: string; secret_enc: string;
  uid_validity: string | null; last_uid: string | number;
}

export function mailboxConfigOf(row: MailboxRow, key: string): MailboxConfig {
  return {
    email: row.email, displayName: row.display_name, username: row.username, password: openSecret(row.secret_enc, key),
    imap: { host: row.imap_host, port: row.imap_port }, smtp: { host: row.smtp_host, port: row.smtp_port },
  };
}

const TRUNCATED_NOTE = '(E-mail grande demais para mostrar aqui. Abra no seu e-mail para ver o conteúdo completo.)';

export async function syncMailboxes(deps: Deps, limit = 20): Promise<{ mailboxes: number; imported: number }> {
  const key = deps.config.CHANNEL_SECRETS_KEY;
  if (!key) return { mailboxes: 0, imported: 0 };
  const claimed = (
    await deps.db.platform.query<MailboxRow>(
      `UPDATE user_mailboxes SET sync_locked_until = now() + interval '5 minutes'
        WHERE id IN (
          SELECT m.id FROM user_mailboxes m
            JOIN tenants t ON t.id = m.tenant_id
            LEFT JOIN users u ON u.id = m.user_id
           WHERE t.status IN ('active','past_due','trialing')
             AND (m.user_id IS NULL OR u.active)
             AND (m.sync_locked_until IS NULL OR m.sync_locked_until < now())
             AND (m.last_sync_at IS NULL
                  OR (m.status = 'active' AND m.last_sync_at < now() - interval '50 seconds')
                  OR (m.status = 'error' AND m.last_sync_at < now() - interval '15 minutes'))
           ORDER BY m.last_sync_at NULLS FIRST
           LIMIT $1
           FOR UPDATE OF m SKIP LOCKED)
        RETURNING *`,
      [limit],
    )
  ).rows;
  // Caixas pessoais antes da de marketing: se o cliente escreveu para o vendedor com cópia
  // para o marketing, a conversa fica com o vendedor (e não com o rodízio).
  let imported = 0;
  for (const group of [claimed.filter((m) => m.kind === 'seller'), claimed.filter((m) => m.kind === 'marketing')]) {
    for (let i = 0; i < group.length; i += 5) {
      const n = await Promise.all(group.slice(i, i + 5).map((mb) => syncOne(deps, mb, key)));
      imported += n.reduce((x, y) => x + y, 0);
    }
  }
  return { mailboxes: claimed.length, imported };
}

export type SkipReason = 'proprio' | 'automatico' | 'interno' | 'repetido' | 'remetente_invalido';
export interface SyncReport {
  ok: boolean; error: string | null; imported: number;
  skipped: { from: string; subject: string; reason: SkipReason }[];
}

/**
 * Lê uma caixa já reservada. `sinceDays` (botão "Ler agora"): relê também os e-mails dos
 * últimos dias; os já gravados não duplicam (mesmo id da caixa/UID).
 */
export async function syncOne(deps: Deps, mb: MailboxRow, key: string, opts: { sinceDays?: number } = {}): Promise<number> {
  return (await syncReport(deps, mb, key, opts)).imported;
}

export async function syncReport(deps: Deps, mb: MailboxRow, key: string, opts: { sinceDays?: number } = {}): Promise<SyncReport> {
  const lastUid = Number(mb.last_uid);
  let res;
  try {
    res = await deps.messaging.fetchMailbox(mailboxConfigOf(mb, key), { uidValidity: mb.uid_validity, lastUid }, opts);
  } catch (e) {
    const msg = (e instanceof ProviderError ? e.message : 'Falha ao ler a caixa de e-mail').slice(0, 500);
    await deps.db.platform.query(
      `UPDATE user_mailboxes SET status = 'error', last_error = $2, last_sync_at = now(), sync_locked_until = NULL WHERE id = $1`,
      [mb.id, msg],
    );
    return { ok: false, error: msg, imported: 0, skipped: [] };
  }
  const sameBox = res.uidValidity === mb.uid_validity;
  // Primeira leitura (ou caixa recriada no servidor): os UIDs antigos não valem; parte do ponto atual
  let reached = sameBox ? lastUid : res.lastUid;
  const report: SyncReport = { ok: true, error: null, imported: 0, skipped: [] };
  if (sameBox || opts.sinceDays) {
    for (const m of res.messages) {
      try {
        const r = await importMail(deps, mb, res.uidValidity, m);
        if (r === true) report.imported++;
        else report.skipped.push({ from: m.from.slice(0, 200), subject: (m.subject ?? '').slice(0, 200), reason: r });
      } catch (e) {
        console.error('[mailbox] falha ao gravar e-mail', mb.id, m.uid, (e as Error).message);
        break; // tenta de novo na próxima rodada a partir daqui
      }
      reached = Math.max(reached, m.uid);
    }
    if (!sameBox) reached = Math.max(reached, res.lastUid);
  }
  await deps.db.platform.query(
    `UPDATE user_mailboxes SET uid_validity = $2, last_uid = GREATEST($3, 0), last_sync_at = now(), status = 'active',
            last_error = NULL, sync_locked_until = NULL WHERE id = $1`,
    [mb.id, res.uidValidity, reached],
  );
  return report;
}

async function importMail(deps: Deps, mb: MailboxRow, uidValidity: string, m: FetchedMail): Promise<true | SkipReason> {
  const from = parseAddress(m.from);
  if (!from) return 'remetente_invalido';
  if (from.email === mb.email) return 'proprio';
  if (m.automated) return 'automatico';
  const text = m.truncated
    ? TRUNCATED_NOTE
    : (m.text?.trim() ? m.text : m.html ? htmlToText(m.html) : '').slice(0, MAX_TEXT) || null;
  const html = !m.truncated && m.html && m.html.length <= MAX_HTML ? m.html : null;
  const subject = (m.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 998) || null;
  const at = m.date && !Number.isNaN(m.date.getTime()) && m.date.getTime() <= Date.now() + 5 * 60_000 ? m.date : new Date();
  const domain = mb.email.split('@')[1];
  return deps.db.withPlatform(async (c) => {
    // Colega da empresa não vira conversa com cliente: outra caixa conectada da empresa, ou
    // pessoa da equipe com e-mail do MESMO domínio da caixa. (Login com Gmail etc. não conta:
    // o dono testando do Gmail pessoal precisa ver o e-mail chegar.)
    const internal = await c.query(
      `SELECT 1 FROM user_mailboxes WHERE tenant_id = $1 AND email = $2
       UNION ALL SELECT 1 FROM users WHERE tenant_id = $1 AND lower(email) = $2 AND split_part(lower(email), '@', 2) = $3
       LIMIT 1`,
      [mb.tenant_id, from.email, domain],
    );
    if (internal.rowCount) return 'interno' as const;
    const conv = await ensureConversation(c, mb.tenant_id, from.email, from.name, mb.kind === 'seller' ? mb.user_id : null);
    const stored = await storeInbound(c, conv, {
      providerId: `imap:${mb.id}:${uidValidity}:${m.uid}`,
      messageId: m.messageId?.slice(0, 998) ?? null,
      from, to: addrList(m.to), cc: addrList(m.cc), subject, text, html,
      attachments: m.attachments.slice(0, 50).map((a) => ({ filename: (a.filename ?? 'anexo').slice(0, 200), contentType: a.contentType.slice(0, 100), size: a.size })),
      at, mailboxId: mb.id,
    });
    return stored ? (true as const) : ('repetido' as const);
  });
}

/**
 * "Ler agora" (job do worker): reserva a caixa como a leitura normal, relê os últimos dias e
 * guarda o resultado em user_mailboxes.sync_report com o id do pedido (a tela busca por ele).
 */
export async function syncNowJob(deps: Deps, p: { mailboxId: string; days: number; requestId: string }) {
  const key = deps.config.CHANNEL_SECRETS_KEY;
  const save = (report: SyncReport) => deps.db.platform.query(
    'UPDATE user_mailboxes SET sync_report = $2 WHERE id = $1',
    [p.mailboxId, JSON.stringify({ requestId: p.requestId, at: new Date().toISOString(), ...report, skipped: report.skipped.slice(0, 100) })],
  );
  if (!key) { await save({ ok: false, error: 'O servidor não tem a chave dos canais configurada. Fale com o suporte.', imported: 0, skipped: [] }); return; }
  const row = (await deps.db.platform.query<MailboxRow>(
    `UPDATE user_mailboxes SET sync_locked_until = now() + interval '5 minutes'
      WHERE id = $1 AND (sync_locked_until IS NULL OR sync_locked_until < now()) RETURNING *`,
    [p.mailboxId],
  )).rows[0];
  if (!row) {
    const exists = (await deps.db.platform.query('SELECT 1 FROM user_mailboxes WHERE id = $1', [p.mailboxId])).rowCount;
    if (exists) await save({ ok: false, error: 'A caixa estava sendo lida neste momento. Tente de novo em alguns segundos.', imported: 0, skipped: [] });
    return;
  }
  await save(await syncReport(deps, row, key, { sinceDays: p.days }));
}
