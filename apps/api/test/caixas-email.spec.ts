import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { syncMailboxes } from '../src/messaging/mailbox-sync.js';
import { isBlockedIp, parseRawMail, validHost } from '../src/messaging/mailbox.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.messaging.sent = [];
  t.messaging.mailboxSent = [];
  t.messaging.mailServers.clear();
});

const HOSTINGER = { imapHost: 'imap.hostinger.com', imapPort: 993, smtpHost: 'smtp.hostinger.com', smtpPort: 465 };
const box = (email: string, extra: Record<string, unknown> = {}) => ({ email, displayName: 'Lucas Usaplast', password: 'senha-da-caixa-1', ...HOSTINGER, ...extra });
const connectMine = async (s: Session, email: string, extra: Record<string, unknown> = {}) => {
  const r = await call(t.app, s, 'PUT', '/api/mailboxes/me', box(email, extra));
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
/** Rodada do worker: a primeira leitura marca o ponto de partida; as seguintes trazem os novos. */
const sync = async () => {
  await t.db.platform.query(`UPDATE user_mailboxes SET last_sync_at = now() - interval '2 minutes' WHERE status = 'active' AND last_sync_at IS NOT NULL`);
  return syncMailboxes(t.deps);
};
/**
 * "Ler agora": a API pede (202 + id do pedido), o worker lê e grava o resultado, a tela busca
 * pelo id. Antes do worker rodar o resultado ainda não está pronto.
 */
const readNow = async (who: Session, path = '/api/mailboxes/me') => {
  const r = await call(t.app, who, 'POST', `${path}/sync`, { days: 7 });
  expect(r.statusCode, r.body).toBe(202);
  const { requestId } = r.json();
  expect((await call(t.app, who, 'GET', `${path}/sync/${requestId}`)).json()).toEqual({ done: false });
  await drainJobs(t.deps);
  const res = await call(t.app, who, 'GET', `${path}/sync/${requestId}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const convs = async (tenantId: string) =>
  (await t.db.platform.query(
    `SELECT c.id, c.email, c.assigned_to, c.lead_id, c.unread_count, (SELECT count(*)::int FROM email_messages m WHERE m.conversation_id = c.id) AS n
       FROM email_conversations c WHERE c.tenant_id = $1 ORDER BY c.email`, [tenantId],
  )).rows;

describe('Servidor da caixa: proteção contra rede interna', () => {
  it('quando o servidor é IP, localhost ou nome inválido, então recusa', () => {
    for (const h of ['127.0.0.1', '10.0.0.5', 'localhost', 'imap', 'imap.hostinger.com:993', 'http://imap.x.com', '-a.com']) expect(validHost(h), h).toBe(false);
    for (const h of ['imap.hostinger.com', 'outlook.office365.com', 'imap.gmail.com']) expect(validHost(h), h).toBe(true);
  });
  it('quando o nome resolve para endereço interno, então bloqueia', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1'])
      expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2a02:4780::1', '191.252.1.1']) expect(isBlockedIp(ip), ip).toBe(false);
  });
  it('quando a porta não é a de e-mail seguro, então recusa', async () => {
    const s = await signup(t.app);
    expect((await call(t.app, s, 'PUT', '/api/mailboxes/me', box('a@usaplast.com.br', { imapPort: 143 }))).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/mailboxes/me', box('a@usaplast.com.br', { smtpPort: 25 }))).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/mailboxes/me', box('a@usaplast.com.br', { imapHost: '169.254.169.254' }))).statusCode).toBe(400);
  });
});

describe('Leitura do e-mail cru (IMAP)', () => {
  const raw = (extra = '') => Buffer.from([
    'From: =?UTF-8?Q?Jo=C3=A3o_Silva?= <Joao@Cliente.com>',
    'To: Lucas <lucas@usaplast.com.br>',
    'Cc: compras@cliente.com',
    'Subject: =?UTF-8?Q?Cota=C3=A7=C3=A3o?=',
    'Message-ID: <abc123@cliente.com>',
    'In-Reply-To: <xyz@usaplast.com.br>',
    'Date: Mon, 07 Dec 2026 10:00:00 -0300',
    extra,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Bom dia, quero 100 caixas.',
  ].filter((l, i) => l !== '' || i > 7).join('\r\n'));

  it('quando é e-mail de cliente, então lê remetente, assunto e texto com acento', async () => {
    const m = await parseRawMail(7, raw());
    expect(m).toMatchObject({
      uid: 7, from: 'João Silva <Joao@Cliente.com>', subject: 'Cotação', messageId: '<abc123@cliente.com>',
      inReplyTo: '<xyz@usaplast.com.br>', automated: false, truncated: false,
    });
    expect(m.to).toEqual(['Lucas <lucas@usaplast.com.br>']);
    expect(m.cc).toEqual(['compras@cliente.com']);
    expect(m.text?.trim()).toBe('Bom dia, quero 100 caixas.');
    expect(m.date?.toISOString()).toBe('2026-12-07T13:00:00.000Z');
  });

  it('quando é newsletter ou resposta automática, então marca como automático', async () => {
    expect((await parseRawMail(1, raw('List-Unsubscribe: <https://x.com/u>'))).automated).toBe(true);
    expect((await parseRawMail(1, raw('Auto-Submitted: auto-replied'))).automated).toBe(true);
    expect((await parseRawMail(1, raw('Precedence: bulk'))).automated).toBe(true);
    expect((await parseRawMail(1, raw('Auto-Submitted: no'))).automated).toBe(false);
  });
});

describe('Meu e-mail: conectar', () => {
  it('quando a senha está errada, então não salva e explica', async () => {
    const s = await signup(t.app);
    const r = await call(t.app, s, 'PUT', '/api/mailboxes/me', box('lucas@usaplast.com.br', { password: 'senha-errada' }));
    expect(r.statusCode).toBe(422);
    expect(r.json().message).toMatch(/senha/i);
    expect((await call(t.app, s, 'GET', '/api/mailboxes')).json().mine).toBeNull();
  });

  it('quando conecta, então a senha fica cifrada e nunca volta para a tela', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const saved = await connectMine(s, 'Lucas@Usaplast.com.br');
    expect(saved).toMatchObject({ email: 'lucas@usaplast.com.br', status: 'active', username: 'lucas@usaplast.com.br', secret_hint: '••••xa-1' });
    const all = await call(t.app, s, 'GET', '/api/mailboxes');
    expect(all.body).not.toContain('senha-da-caixa-1');
    expect(all.body).not.toContain('secret_enc');
    const row = (await t.db.platform.query('SELECT secret_enc FROM user_mailboxes')).rows[0];
    expect(row.secret_enc).toMatch(/^v1:/);
    expect(row.secret_enc).not.toContain('senha-da-caixa');
    // Edição sem senha mantém a salva (e testa com ela)
    const edit = await call(t.app, s, 'PUT', '/api/mailboxes/me', { ...box('lucas@usaplast.com.br'), password: undefined, displayName: 'Lucas' });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json().display_name).toBe('Lucas');
  });

  it('quando o mesmo endereço já está numa caixa da empresa, então 409; em outra empresa pode', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await connectMine(s, 'vendas@usaplast.com.br');
    expect((await call(t.app, seller, 'PUT', '/api/mailboxes/me', box('vendas@usaplast.com.br'))).statusCode).toBe(409);
    const other = await signup(t.app);
    await connectMine(other, 'vendas@usaplast.com.br');
  });

  it('quando é vendedor, então só vê e mexe na própria caixa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    await connectMine(a, 'ana@usaplast.com.br');
    await connectMine(b, 'bruno@usaplast.com.br');
    const seen = (await call(t.app, a, 'GET', '/api/mailboxes')).json();
    expect(seen.mine.email).toBe('ana@usaplast.com.br');
    expect(seen.team).toBeNull();
    expect(seen.marketing).toBeNull();
    expect((await call(t.app, a, 'PUT', `/api/mailboxes/users/${b.userId}`, box('x@usaplast.com.br'))).statusCode).toBe(403);
    expect((await call(t.app, a, 'PUT', '/api/mailboxes/marketing', box('mkt@usaplast.com.br'))).statusCode).toBe(403);
    expect((await call(t.app, a, 'DELETE', `/api/mailboxes/users/${b.userId}`)).statusCode).toBe(403);
    // Pelo banco (RLS): mesmo pedindo tudo, o vendedor só enxerga a dele
    const rows = await t.db.withAuth({ tenantId: s.tenantId, userId: a.userId, role: 'seller' } as any, async (c) => (await c.query('SELECT email FROM user_mailboxes')).rows);
    expect(rows.map((r) => r.email)).toEqual(['ana@usaplast.com.br']);
    // Gerente vê a equipe e conecta por alguém
    const team = (await call(t.app, s, 'GET', '/api/mailboxes')).json().team;
    expect(team.filter((u: any) => u.email).map((u: any) => u.email).sort()).toEqual(['ana@usaplast.com.br', 'bruno@usaplast.com.br']);
    const c = await addMember(t.app, s, 'seller');
    expect((await call(t.app, s, 'PUT', `/api/mailboxes/users/${c.userId}`, box('carla@usaplast.com.br'))).statusCode).toBe(200);
    expect((await call(t.app, c, 'GET', '/api/mailboxes')).json().mine.email).toBe('carla@usaplast.com.br');
  });
});

describe('Leitura da caixa (worker)', () => {
  it('quando chega e-mail de cliente, então vira conversa do dono da caixa, sem duplicar e sem importar o histórico', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'Antigo <antigo@cliente.com>', subject: 'Antes de conectar', text: 'velho' });
    await connectMine(seller, 'lucas@usaplast.com.br');
    expect((await sync()).imported).toBe(0); // primeira leitura: só marca o ponto de partida
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'Maria Compras <Maria@Cliente.com>', subject: 'Cotação', text: 'Quero 100 caixas', messageId: '<a1@cliente.com>' });
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'news@loja.com', subject: 'Promo', text: 'x', automated: true });
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'lucas@usaplast.com.br', subject: 'eu mesmo', text: 'x' });
    const colleague = 'carla@usaplast.com.br'; // colega com e-mail da empresa (mesmo domínio da caixa)
    await addMember(t.app, s, 'seller', colleague);
    t.messaging.deliver('lucas@usaplast.com.br', { from: colleague, subject: 'interno', text: 'x' });
    expect((await sync()).imported).toBe(1);
    expect((await sync()).imported).toBe(0); // nada novo: não duplica
    const list = await convs(s.tenantId);
    expect(list).toEqual([expect.objectContaining({ email: 'maria@cliente.com', assigned_to: seller.userId, unread_count: 1, n: 1 })]);
    // O vendedor vê na caixa do Atendimento
    const mine = (await call(t.app, seller, 'GET', '/api/email/conversations')).json();
    expect(mine).toHaveLength(1);
    const d = (await call(t.app, seller, 'GET', `/api/email/conversations/${mine[0].id}`)).json();
    expect(d.messages[0]).toMatchObject({ direction: 'in', from_email: 'maria@cliente.com', from_name: 'Maria Compras', body_text: 'Quero 100 caixas', subject: 'Cotação' });
    expect((await t.db.platform.query('SELECT mailbox_id FROM email_messages')).rows[0].mailbox_id).toBeTruthy();
  });

  it('quando o dono testa do Gmail pessoal (login dele), então o e-mail entra; colega do domínio da empresa não', async () => {
    const s = await signup(t.app, { planCode: 'pro', email: 'dono.teste@gmail.com' });
    await addMember(t.app, s, 'seller', 'bia@usaplast.com.br');
    await connectMine(s, 'gestao@usaplast.com.br');
    await sync();
    t.messaging.deliver('gestao@usaplast.com.br', { from: 'Dono <Dono.Teste@gmail.com>', subject: 'Teste', text: 'chegou?' });
    t.messaging.deliver('gestao@usaplast.com.br', { from: 'bia@usaplast.com.br', subject: 'Interno', text: 'x' });
    expect((await sync()).imported).toBe(1);
    expect((await convs(s.tenantId)).map((c) => c.email)).toEqual(['dono.teste@gmail.com']);
  });

  it('quando clica "Ler agora", então traz os e-mails de antes da conexão e explica o que foi ignorado, sem duplicar', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'maria@cliente.com', subject: 'Antes de conectar', text: 'oi', date: new Date(Date.now() - 2 * 86_400_000) });
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'velho@cliente.com', subject: 'Muito antigo', text: 'x', date: new Date(Date.now() - 20 * 86_400_000) });
    await connectMine(seller, 'lucas@usaplast.com.br');
    await sync(); // primeira leitura do worker: só marca o ponto de partida
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'promo@loja.com', subject: 'Oferta', text: 'x', automated: true });
    const r = await readNow(seller);
    expect(r).toMatchObject({ done: true, ok: true, imported: 1, skipped: [{ from: 'promo@loja.com', subject: 'Oferta', reason: 'automatico' }] });
    expect((await convs(s.tenantId)).map((c) => c.email)).toEqual(['maria@cliente.com']);
    // De novo: nada duplica (o já gravado aparece como repetido)
    const again = await readNow(seller);
    expect(again.imported).toBe(0);
    expect(again.skipped.map((x: any) => x.reason).sort()).toEqual(['automatico', 'repetido']);
    expect((await convs(s.tenantId))[0].n).toBe(1);
    // A leitura normal continua do ponto certo (não volta atrás)
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'joao@cliente.com', subject: 'Novo', text: 'x' });
    expect((await sync()).imported).toBe(1);
    // Vendedor não lê a caixa de marketing; sem caixa: 404
    expect((await call(t.app, seller, 'POST', '/api/mailboxes/marketing/sync', {})).statusCode).toBe(403);
    expect((await call(t.app, s, 'POST', '/api/mailboxes/me/sync', {})).statusCode).toBe(404);
  });

  it('quando o vendedor responde, então sai pelo e-mail dele (SMTP), encadeado, e não pela conta da empresa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await connectMine(seller, 'lucas@usaplast.com.br');
    await sync();
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'maria@cliente.com', subject: 'Cotação', text: 'Oi', messageId: '<a1@cliente.com>' });
    await sync();
    const conv = (await call(t.app, seller, 'GET', '/api/email/conversations')).json()[0];
    const r = await call(t.app, seller, 'POST', `/api/email/conversations/${conv.id}/reply`, { text: 'Segue o orçamento.' });
    expect(r.statusCode, r.body).toBe(201);
    expect(t.messaging.sent).toHaveLength(0); // nada pela Resend
    expect(t.messaging.mailboxSent).toHaveLength(1);
    const out = t.messaging.mailboxSent[0];
    expect(out.from).toBe('lucas@usaplast.com.br');
    expect(out.message).toMatchObject({ to: 'maria@cliente.com', subject: 'Re: Cotação', headers: { 'In-Reply-To': '<a1@cliente.com>' } });
    expect(out.message.replyTo).toBeUndefined();
    const row = (await t.db.platform.query(`SELECT from_email, message_id, status, mailbox_id FROM email_messages WHERE direction = 'out'`)).rows[0];
    expect(row).toMatchObject({ from_email: 'lucas@usaplast.com.br', status: 'sent', message_id: out.id });
    expect(row.mailbox_id).toBeTruthy();
    // A resposta do cliente à nossa mensagem volta pela mesma caixa e cai na mesma conversa
    t.messaging.deliver('lucas@usaplast.com.br', { from: 'maria@cliente.com', subject: 'Re: Cotação', text: 'Fechado!', inReplyTo: out.id, messageId: '<a2@cliente.com>' });
    await sync();
    expect((await convs(s.tenantId))[0].n).toBe(3);
  });

  it('quando a caixa para de funcionar, então mostra o erro e só tenta de novo depois de 15 min', async () => {
    const s = await signup(t.app);
    await connectMine(s, 'dona@usaplast.com.br');
    await sync();
    await t.db.platform.query(`UPDATE user_mailboxes SET imap_host = 'imap.falha.com.br'`);
    await sync();
    const mine = (await call(t.app, s, 'GET', '/api/mailboxes')).json().mine;
    expect(mine.status).toBe('error');
    expect(mine.last_error).toMatch(/conectar/);
    expect((await sync()).mailboxes).toBe(0);
    await t.db.platform.query(`UPDATE user_mailboxes SET last_sync_at = now() - interval '16 minutes'`);
    expect((await syncMailboxes(t.deps)).mailboxes).toBe(1);
  });

  it('quando dois workers leem ao mesmo tempo, então cada caixa é lida por um só', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await connectMine(s, 'dona@usaplast.com.br');
    await connectMine(seller, 'lucas@usaplast.com.br');
    const [a, b] = await Promise.all([syncMailboxes(t.deps), syncMailboxes(t.deps)]);
    expect(a.mailboxes + b.mailboxes).toBe(2);
  });

  it('quando o vendedor é desativado ou a empresa suspensa, então a caixa não é lida', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await connectMine(seller, 'lucas@usaplast.com.br');
    await t.db.platform.query('UPDATE users SET active = false WHERE id = $1', [seller.userId]);
    expect((await syncMailboxes(t.deps)).mailboxes).toBe(0);
    await t.db.platform.query('UPDATE users SET active = true WHERE id = $1', [seller.userId]);
    await t.db.platform.query(`UPDATE tenants SET status = 'canceled' WHERE id = $1`, [s.tenantId]);
    expect((await syncMailboxes(t.deps)).mailboxes).toBe(0);
  });
});

describe('E-mail de marketing', () => {
  async function scenario() {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const bruno = await addMember(t.app, s, 'seller');
    await connectMine(ana, 'ana@usaplast.com.br');
    const r = await call(t.app, s, 'PUT', '/api/mailboxes/marketing', box('marketing@usaplast.com.br', { displayName: 'Usaplast Ofertas' }));
    expect(r.statusCode, r.body).toBe(200);
    await sync();
    return { s, ana, bruno };
  }

  it('quando o cliente responde a campanha, então a conversa vai para o dono do lead', async () => {
    const { s, bruno } = await scenario();
    await createLead(t.app, bruno, { name: 'Maria', email: 'maria@cliente.com' });
    t.messaging.deliver('marketing@usaplast.com.br', { from: 'maria@cliente.com', subject: 'Re: Oferta', text: 'Tenho interesse' });
    await sync();
    const [c] = await convs(s.tenantId);
    expect(c).toMatchObject({ email: 'maria@cliente.com', assigned_to: bruno.userId, n: 1 });
    expect(c.lead_id).toBeTruthy();
    expect((await call(t.app, bruno, 'GET', '/api/email/conversations')).json()).toHaveLength(1);
  });

  it('quando o mesmo e-mail chega na caixa do vendedor e no marketing (cópia), então grava uma vez só', async () => {
    const { s, ana } = await scenario();
    const mail = { from: 'joao@cliente.com', subject: 'Pedido', text: 'Oi', messageId: '<dup1@cliente.com>' };
    t.messaging.deliver('ana@usaplast.com.br', mail);
    t.messaging.deliver('marketing@usaplast.com.br', mail);
    await sync();
    const list = await convs(s.tenantId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ n: 1, unread_count: 1 });
    expect([ana.userId]).toContain(list[0].assigned_to);
  });

  it('quando envia campanha, então as respostas vão para o e-mail de marketing (e ele é o remetente se for do mesmo domínio)', async () => {
    const { s } = await scenario();
    expect((await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Usaplast', fromEmail: 'contato@usaplast.com.br', apiKey: 're_live_SEGREDO_1234567' })).statusCode).toBe(200);
    await createLead(t.app, s, { name: 'Maria', email: 'maria@cliente.com' });
    const c = (await call(t.app, s, 'POST', '/api/campaigns', { channel: 'email', name: 'Oferta', content: { subject: 'Oferta', body: 'Olá' } })).json();
    expect((await call(t.app, s, 'POST', `/api/campaigns/${c.id}/send`)).statusCode).toBe(200);
    await drainJobs(t.deps);
    const sent = t.messaging.sent.find((m) => m.to === 'maria@cliente.com')!.payload as any;
    expect(sent.replyTo).toBe('marketing@usaplast.com.br');
    expect(t.messaging.mailboxSent).toHaveLength(0); // campanha não sai pelo SMTP (limites do provedor)
  });

  it('quando é gerente, então conecta e remove; a caixa de marketing não aparece para o vendedor', async () => {
    const { s, ana } = await scenario();
    expect((await call(t.app, s, 'GET', '/api/mailboxes')).json().marketing.email).toBe('marketing@usaplast.com.br');
    expect((await call(t.app, ana, 'GET', '/api/mailboxes')).json().marketing).toBeNull();
    expect((await call(t.app, s, 'DELETE', '/api/mailboxes/marketing')).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/mailboxes')).json().marketing).toBeNull();
  });
});
