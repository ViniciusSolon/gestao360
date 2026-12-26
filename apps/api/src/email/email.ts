import { html } from '../lib/html.js';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
}

export interface EmailSender {
  send(msg: EmailMessage): Promise<void>;
}

/**
 * E-mails da plataforma (convites, acesso, nova senha) pelo Resend, com a chave da
 * PLATAFORMA (não a dos clientes). Sem a chave configurada, usa o ConsoleEmailSender.
 */
export class ResendEmailSender implements EmailSender {
  constructor(private apiKey: string, private from: string) {}
  async send(msg: EmailMessage) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: this.from, to: [msg.to], subject: msg.subject, html: msg.html }),
        signal: ctrl.signal,
      });
      // O job tenta de novo em caso de erro; a mensagem não leva o conteúdo do e-mail (tem link secreto)
      if (!res.ok) throw new Error(`Resend respondeu ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createEmailSender(cfg: { PLATFORM_EMAIL_API_KEY?: string; PLATFORM_EMAIL_FROM?: string }): EmailSender {
  return cfg.PLATFORM_EMAIL_API_KEY && cfg.PLATFORM_EMAIL_FROM
    ? new ResendEmailSender(cfg.PLATFORM_EMAIL_API_KEY, cfg.PLATFORM_EMAIL_FROM)
    : new ConsoleEmailSender();
}

/** Transporte de desenvolvimento: só registra (sem a chave da plataforma configurada). */
export class ConsoleEmailSender implements EmailSender {
  async send(msg: EmailMessage) {
    console.log(`[email] para=${msg.to} assunto="${msg.subject}"`);
  }
}

// Templates: toda interpolação passa por escape (tag html``)
export const templates = {
  invite(p: { tenantName: string; inviterName: string; url: string }): Omit<EmailMessage, 'to'> {
    return {
      subject: `Convite para ${p.tenantName} na Lever 360`,
      html: html`<p>${p.inviterName} convidou você para a equipe <strong>${p.tenantName}</strong>.</p>
<p><a href="${p.url}">Aceitar convite</a></p><p>O link expira em 7 dias.</p>`,
    };
  },
  ownerAccess(p: { name: string; tenantName: string; url: string }): Omit<EmailMessage, 'to'> {
    return {
      subject: `Seu acesso à Lever 360 — ${p.tenantName}`,
      html: html`<p>Olá, ${p.name}!</p>
<p>A conta da <strong>${p.tenantName}</strong> na Lever 360 está pronta. Defina sua senha para entrar:</p>
<p><a href="${p.url}">Definir minha senha</a></p><p>O link vale por 7 dias e pode ser usado uma única vez.</p>`,
    };
  },
  passwordReset(p: { name: string; url: string; byAdmin: boolean }): Omit<EmailMessage, 'to'> {
    return {
      subject: 'Redefinir sua senha — Lever 360',
      html: html`<p>Olá, ${p.name}!</p>
<p>${p.byAdmin ? 'Um administrador da sua empresa gerou' : 'Recebemos um pedido para criar'} uma nova senha para a sua conta na Lever 360.</p>
<p><a href="${p.url}">Criar nova senha</a></p>
<p>O link vale por ${p.byAdmin ? '24 horas' : '1 hora'} e pode ser usado uma única vez. Se não foi você, ignore este e-mail: sua senha atual continua valendo.</p>`,
    };
  },
  platformPasswordReset(p: { name: string; url: string }): Omit<EmailMessage, 'to'> {
    return {
      subject: 'Redefinir sua senha do painel — Lever 360',
      html: html`<p>Olá, ${p.name}!</p>
<p>Recebemos um pedido para criar uma nova senha do painel da plataforma Lever 360.</p>
<p><a href="${p.url}">Criar nova senha</a></p>
<p>O link vale por 1 hora e pode ser usado uma única vez. Para concluir, tenha em mãos o app autenticador ou um código de recuperação. Se não foi você, ignore este e-mail e avise a equipe: sua senha atual continua valendo.</p>`,
    };
  },
  platformInvite(p: { name: string; url: string; role: string; invitedBy: string | null; reset: boolean }): Omit<EmailMessage, 'to'> {
    return {
      subject: p.reset ? 'Refaça seu acesso ao painel — Lever 360' : 'Convite para o painel da plataforma — Lever 360',
      html: html`<p>Olá, ${p.name}!</p>
<p>${p.reset ? 'Seu acesso ao painel da plataforma Lever 360 foi refeito' : 'Você foi convidado para o painel da plataforma Lever 360'}${p.invitedBy ? ` por ${p.invitedBy}` : ''}, com o cargo <strong>${p.role}</strong>.</p>
<p><a href="${p.url}">Ativar meu acesso</a></p>
<p>No link você cria a senha e cadastra o app autenticador (Google Authenticator, Authy, 1Password…), que é obrigatório para entrar no painel. O link vale por 48 horas e pode ser usado uma única vez. Se você não esperava este e-mail, ignore.</p>`,
    };
  },
  subscriptionActive(p: { tenantName: string; planName: string }): Omit<EmailMessage, 'to'> {
    return {
      subject: 'Assinatura ativada',
      html: html`<p>A assinatura do plano <strong>${p.planName}</strong> para ${p.tenantName} está ativa.</p>`,
    };
  },
};
