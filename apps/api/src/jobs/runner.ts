import type { Deps } from '../deps.js';
import { syncSubscription } from '../billing/sync.js';
import { templates } from '../email/email.js';
import { dispatchCampaign } from '../messaging/dispatch.js';
import { processWhatsAppWebhook } from '../messaging/whatsapp-inbox.js';
import { processEvolutionWebhook } from '../messaging/evolution-inbox.js';
import { processEmailReceived } from '../messaging/email-inbox.js';
import { runCarteiraAutomations } from './carteira.js';
import { runDunning } from '../modules/dunning.js';
import { consultNfe } from '../modules/order-nfe.js';
import { fiscalCertAlerts } from '../modules/fiscal.js';
import type { TenantAuth } from '../auth/guards.js';
import { syncMailboxes, syncNowJob } from '../messaging/mailbox-sync.js';
import { sendLeverAiEmail, sendLeverAiWhatsApp } from '../messaging/leverai-send.js';
import { huntStep } from '../prospect/hunt.js';
import { automationStep, dispatchAutomationEvent } from '../automation/engine.js';
import { dispatchConnectionLost, dispatchWebhook, runScheduledAutomations } from '../automation/triggers.js';

type Handler = (deps: Deps, payload: any) => Promise<void>;

export const handlers: Record<string, Handler> = {
  'billing.sync_subscription': (deps, p) => syncSubscription(deps, p.subscriptionId),
  'email.invite': (deps, p) => deps.email.send({ to: p.to, ...templates.invite(p) }),
  'campaign.dispatch': (deps, p) => dispatchCampaign(deps, p.campaignId, p.run ?? 0),
  'email.owner_access': (deps, p) => deps.email.send({ to: p.to, ...templates.ownerAccess(p) }),
  'email.password_reset': (deps, p) => deps.email.send({ to: p.to, ...templates.passwordReset(p) }),
  'email.platform_password_reset': (deps, p) => deps.email.send({ to: p.to, ...templates.platformPasswordReset(p) }),
  'email.platform_invite': (deps, p) => deps.email.send({ to: p.to, ...templates.platformInvite(p) }),
  'whatsapp.webhook': (deps, p) => processWhatsAppWebhook(deps, p),
  'whatsapp.evolution': (deps, p) => processEvolutionWebhook(deps, p),
  'email.received': (deps, p) => processEmailReceived(deps, p),
  // "Ler agora" da caixa de e-mail: a API pede, o worker lê e guarda o resultado
  'mailbox.sync_now': (deps, p) => syncNowJob(deps, p),
  'leverai.whatsapp': (deps, p) => sendLeverAiWhatsApp(deps, p),
  'leverai.email': (deps, p) => sendLeverAiEmail(deps, p),
  // resposta automática (fora do horário, menu): mesmo envio seguro, sem repetir
  'whatsapp.auto_reply': (deps, p) => sendLeverAiWhatsApp(deps, p),
  // Caçadas: uma chamada ao Google por passo; o passo agenda o próximo
  'prospect.step': (deps, p) => huntStep(deps, p),
  // Automações: o evento cria a execução; cada passo executa blocos e agenda a espera
  'automation.event': (deps, p) => dispatchAutomationEvent(deps, p),
  'automation.step': (deps, p) => automationStep(deps, p),
  'automation.connection': (deps, p) => dispatchConnectionLost(deps, p),
  'automation.webhook': (deps, p) => dispatchWebhook(deps, p),
  // aviso automático da Focus: consulta a nota em nome de quem a enviou
  'fiscal.nfe_hook': (deps, p) => consultNfe(deps, { tenantId: p.tenantId, userId: p.userId, role: 'admin' } as TenantAuth, p.orderId, 'webhook'),
  'email.subscription_active': (deps, p) => deps.email.send({ to: p.to, ...templates.subscriptionActive(p) }),
};

/**
 * Pega o próximo job livre com FOR UPDATE SKIP LOCKED: vários workers em
 * paralelo nunca pegam o mesmo job. Jobs "presos" (worker morreu) voltam após 5 min.
 */
async function claim(deps: Deps) {
  return deps.db.withPlatform(async (c) => {
    const r = await c.query(
      `UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
        WHERE id = (
          SELECT id FROM jobs
           WHERE (status = 'queued' AND run_at <= now())
              OR (status = 'running' AND locked_at < now() - interval '5 minutes')
           ORDER BY run_at, id
           FOR UPDATE SKIP LOCKED
           LIMIT 1)
        RETURNING id, type, payload, attempts, max_attempts`,
    );
    return r.rows[0] as { id: string; type: string; payload: any; attempts: number; max_attempts: number } | undefined;
  });
}

export async function runOneJob(deps: Deps): Promise<boolean> {
  const job = await claim(deps);
  if (!job) return false;
  const handler = handlers[job.type];
  try {
    if (!handler) throw new Error(`sem handler para ${job.type}`);
    await handler(deps, job.payload);
    await deps.db.platform.query(`UPDATE jobs SET status = 'done', last_error = NULL WHERE id = $1`, [job.id]);
  } catch (e) {
    const failed = job.attempts >= job.max_attempts;
    await deps.db.platform.query(
      `UPDATE jobs SET status = $2, last_error = $3,
              run_at = now() + (interval '10 seconds' * power(2, attempts))
        WHERE id = $1`,
      [job.id, failed ? 'failed' : 'queued', String((e as Error).message).slice(0, 2000)],
    );
  }
  return true;
}

/** Processa até a fila esvaziar (usado nos testes e no worker). */
export async function drainJobs(deps: Deps, max = 100): Promise<number> {
  let n = 0;
  while (n < max && (await runOneJob(deps))) n++;
  return n;
}

/**
 * Limpeza (SEC-12): sessões e desafios vencidos, chaves de idempotência antigas e
 * contadores de rate limit fora da janela. Idempotente; seguro com N workers.
 */
export async function purgeExpired(deps: Deps) {
  const q = (sql: string) => deps.db.platform.query(sql).then((r) => r.rowCount ?? 0);
  return {
    sessions: await q(`DELETE FROM sessions WHERE expires_at < now() - interval '1 day'`),
    platformSessions: await q(`DELETE FROM platform_sessions WHERE expires_at < now() - interval '1 day'`),
    challenges: await q(`DELETE FROM platform_login_challenges WHERE expires_at < now() - interval '1 hour'`),
    idempotencyKeys: await q(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '7 days'`),
    throttle: await q(`DELETE FROM auth_throttle WHERE window_start < now() - interval '1 day'`),
    webhookHits: await q(`DELETE FROM automation_webhook_hits WHERE window_start < now() - interval '1 hour'`),
  };
}

const PURGE_EVERY_MS = 60 * 60 * 1000;
const SCHEDULE_EVERY_MS = 30 * 1000; // execuções agendadas e aniversários (o horário é por minuto)
// régua de cobrança: a chave única por parcela/etapa/canal impede repetir; 10 min basta para a hora de envio
const DUNNING_EVERY_MS = 10 * 60 * 1000;
const MAILBOX_EVERY_MS = 20 * 1000; // cada caixa é lida no máximo a cada ~1 min (regra no banco)

export function startWorkerLoop(deps: Deps, intervalMs = 1000) {
  let stopped = false;
  let lastPurge = 0;
  let lastSchedule = 0;
  let lastDunning = 0;
  const tick = async () => {
    if (stopped) return;
    try {
      await drainJobs(deps);
      if (Date.now() - lastSchedule > SCHEDULE_EVERY_MS) {
        lastSchedule = Date.now();
        await runScheduledAutomations(deps).catch((e) => console.error('[worker] automações agendadas', (e as Error).message));
      }
      if (Date.now() - lastDunning > DUNNING_EVERY_MS) {
        lastDunning = Date.now();
        await runDunning(deps).catch((e) => console.error('[worker] régua de cobrança', (e as Error).message));
      }
      if (Date.now() - lastPurge > PURGE_EVERY_MS) {
        lastPurge = Date.now();
        await purgeExpired(deps);
        await runCarteiraAutomations(deps).catch((e) => console.error('[worker] carteira', (e as Error).message));
        await fiscalCertAlerts(deps).catch((e) => console.error('[worker] certificados', (e as Error).message));
      }
    } catch (e) {
      console.error('[worker]', (e as Error).message);
    }
    if (!stopped) setTimeout(tick, intervalMs);
  };
  setTimeout(tick, intervalMs);

  // Caixas de e-mail próprias (IMAP): laço separado, para uma caixa lenta não atrasar a fila de jobs
  const mailTick = async () => {
    if (stopped) return;
    try {
      await syncMailboxes(deps);
    } catch (e) {
      console.error('[worker] caixas de e-mail', (e as Error).message);
    }
    if (!stopped) setTimeout(mailTick, MAILBOX_EVERY_MS);
  };
  setTimeout(mailTick, intervalMs);
  return () => {
    stopped = true;
  };
}
