import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';

/** Financeiro › Conciliação bancária (OFX, migration 069). */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const TODAY = todaySP();
const D = (n: number) => addDays(TODAY, n);
const ymd = (iso: string) => iso.replaceAll('-', '');
type Opt = { id: string; kind: string; name: string };
const ok = async (p: Promise<{ statusCode: number; body: string; json: () => any }>, code = 200) => {
  const r = await p;
  expect(r.statusCode, r.body).toBe(code);
  return r.json();
};

/** OFX 1.x (SGML, Windows-1252, sem fechar as tags), como o internet banking exporta. */
function ofx(lines: { id: string; date: string; amount: string; memo: string }[], ledger?: { amount: string; date: string }) {
  const trn = lines.map((l) => `<STMTTRN>\n<TRNTYPE>${l.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}\n<DTPOSTED>${ymd(l.date)}120000[-3:BRT]\n<TRNAMT>${l.amount}\n<FITID>${l.id}\n<MEMO>${l.memo}\n</STMTTRN>`).join('\n');
  const text = `OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nCHARSET:1252\n\n<OFX>\n<BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL\n<BANKACCTFROM><BANKID>0341<BRANCHID>1234<ACCTID>56789-0<ACCTTYPE>CHECKING</BANKACCTFROM>\n<BANKTRANLIST><DTSTART>${ymd(D(-30))}<DTEND>${ymd(TODAY)}\n${trn}\n</BANKTRANLIST>${ledger ? `<LEDGERBAL><BALAMT>${ledger.amount}<DTASOF>${ymd(ledger.date)}</LEDGERBAL>` : ''}</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  return Buffer.from(text, 'latin1').toString('base64');
}

async function setup() {
  const s = await signup(t.app, { planCode: 'pro' });
  const o = (await call(t.app, s, 'GET', '/api/finance/options')).json().items as Opt[];
  const id = (kind: string, name: string) => o.find((x) => x.kind === kind && x.name === name)!.id;
  const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Mercado Bom Preço' })).json().id;
  const sup = (await call(t.app, s, 'POST', '/api/suppliers', { name: 'Papelaria Central' })).json().id;
  return { s, cust, sup, caixa: id('account', 'Caixa'), cc: id('account', 'Conta corrente'), outras: id('category_out', 'Outras despesas') };
}
const importar = (s: Session, accountId: string, content: string) =>
  ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/importar', { accountId, fileName: 'extrato.ofx', content }), 201);
const view = (s: Session, accountId: string, tab = 'pending') => ok(call(t.app, s, 'GET', `/api/gestao/conciliacao?accountId=${accountId}&tab=${tab}`));
const line = (d: any, memo: string) => d.lines.find((l: any) => l.description.includes(memo));
const act = (s: Session, id: string, path: string, body: Record<string, unknown> = {}) => call(t.app, s, 'POST', `/api/gestao/conciliacao/linhas/${id}/${path}`, body);

describe('Conciliação bancária (OFX)', () => {
  it('lê e importa o OFX sem duplicar, lembra a conta e compara o saldo do banco com o do sistema', async () => {
    const { s, cc } = await setup();
    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${cc}/saldo-inicial`, { openingCents: 1000_00, openingDate: D(-30) }));
    const file = ofx([
      { id: 'A1', date: D(-5), amount: '1.234,56', memo: 'PIX RECEBIDO JOSÉ &amp; CIA' },
      { id: 'A2', date: D(-4), amount: '-45.90', memo: 'TARIFA PACOTE SERVIÇOS' },
    ], { amount: '2188.66', date: D(-1) });
    const lido = await ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/ler', { fileName: 'extrato.ofx', content: file }));
    expect(lido).toMatchObject({ bankId: '0341', acctRef: '1234/56789-0', count: 2, creditsCents: 1234_56, debitsCents: -45_90, ledgerCents: 2188_66, ledgerDate: D(-1), suggestedAccountId: null });

    expect(await importar(s, cc, file)).toMatchObject({ total: 2, added: 2, duplicates: 0 });
    // o mesmo arquivo de novo (ou um período que se sobrepõe) não duplica
    expect(await importar(s, cc, file)).toMatchObject({ total: 2, added: 0, duplicates: 2 });
    expect((await ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/ler', { fileName: 'x.ofx', content: file }))).suggestedAccountId).toBe(cc);

    const d = await view(s, cc);
    expect(d.lines.map((l: any) => [l.date, l.amountCents, l.description])).toEqual([
      [D(-5), 1234_56, 'PIX RECEBIDO JOSÉ & CIA'], [D(-4), -45_90, 'TARIFA PACOTE SERVIÇOS'],
    ]);
    // banco diz 2.188,66; o sistema só conhece o saldo inicial (1.000,00): diferença = o que falta lançar
    expect(d.accounts.find((a: any) => a.id === cc)).toMatchObject({ pending: 2, ledger: { date: D(-1), bankCents: 2188_66, systemCents: 1000_00, diffCents: 1188_66 } });
    expect(d.imports).toHaveLength(2);

    // arquivo que não é OFX, ou vazio
    expect((await call(t.app, s, 'POST', '/api/gestao/conciliacao/ler', { fileName: 'x.csv', content: Buffer.from('data;valor\n1;2').toString('base64') })).json().error).toBe('ofx_invalid');
    expect((await call(t.app, s, 'POST', '/api/gestao/conciliacao/importar', { accountId: cc, fileName: 'x.ofx', content: ofx([]) })).json().error).toBe('ofx_invalid');
    // vendedor não vê
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/gestao/conciliacao')).statusCode).toBe(403);
  });

  it('sugere e concilia: baixa existente, título em aberto, tarifa, transferência, ignorar e desfazer', async () => {
    const { s, cust, sup, caixa, cc, outras } = await setup();
    // receita já baixada na Conta corrente
    const rec = (await ok(call(t.app, s, 'POST', '/api/finance/receitas', { issueDate: D(-30), partyId: cust, description: 'Venda balcão', dueDate: D(-3), subtotalCents: 310_00, accountId: cc }), 201))[0];
    await ok(call(t.app, s, 'POST', `/api/finance/receitas/${rec.id}/payments`, { amountCents: 310_00, paidOn: D(-3) }), 201);
    // despesa em aberto (sem baixa)
    const pay = (await ok(call(t.app, s, 'POST', '/api/finance/despesas', { issueDate: D(-30), partyId: sup, description: 'Material', dueDate: D(-6), subtotalCents: 150_00, accountId: cc }), 201))[0];
    await importar(s, cc, ofx([
      { id: 'L1', date: D(-2), amount: '310.00', memo: 'PIX MERCADO BOM PRECO' },
      { id: 'L2', date: D(-4), amount: '-150,00', memo: 'BOLETO PAPELARIA' },
      { id: 'L3', date: D(-1), amount: '-12.90', memo: 'TARIFA' },
      { id: 'L4', date: D(-1), amount: '-100.00', memo: 'APLICACAO AUTOMATICA' },
      { id: 'L5', date: D(-1), amount: '55.00', memo: 'ESTORNO QUALQUER' },
    ]));
    let d = await view(s, cc);
    expect(line(d, 'PIX').suggestion).toMatchObject({ type: 'movement', mkind: 'receivable_payment', description: 'Venda balcão', party: 'Mercado Bom Preço', days: 1 });
    expect(line(d, 'BOLETO').suggestion).toMatchObject({ type: 'title', kind: 'despesas', id: pay.id, party: 'Papelaria Central', days: 2 });
    expect(line(d, 'TARIFA').suggestion).toBeNull();

    // 1. casar com a baixa que já existe
    const sug = line(d, 'PIX').suggestion;
    await ok(act(s, line(d, 'PIX').id, 'conciliar', { kind: sug.mkind, id: sug.mid }));
    // 2. baixar o título com o valor e a data do banco, na conta do extrato
    await ok(act(s, line(d, 'BOLETO').id, 'baixar', { kind: 'despesas', id: pay.id }));
    const t2 = (await ok(call(t.app, s, 'GET', `/api/finance/despesas/${pay.id}`)));
    expect(t2.title).toMatchObject({ status: 'paid', paid_on: D(-4) });
    expect((await t.db.platform.query('SELECT account_id FROM payable_payments WHERE payable_id = $1', [pay.id])).rows[0].account_id).toBe(cc);
    // 3. tarifa vira lançamento avulso, já conciliado
    await ok(act(s, line(d, 'TARIFA').id, 'lancar', { categoryId: outras }));
    // 4. aplicação: transferência para o Caixa
    await ok(act(s, line(d, 'APLICACAO').id, 'transferir', { otherAccountId: caixa }));
    // 5. ignorar e desfazer
    await ok(act(s, line(d, 'ESTORNO').id, 'ignorar', { note: 'volta amanhã' }));
    expect((await view(s, cc, 'ignored')).lines.map((l: any) => [l.description, l.ignoreNote])).toEqual([['ESTORNO QUALQUER', 'volta amanhã']]);
    await ok(act(s, line(d, 'ESTORNO').id, 'desfazer'));
    expect((await view(s, cc)).lines.map((l: any) => l.description)).toEqual(['ESTORNO QUALQUER']);

    const matched = await view(s, cc, 'matched');
    expect(matched.lines.map((l: any) => [l.description, l.match.kind, l.match.description])).toEqual([
      ['TARIFA', 'cash_entry', 'TARIFA'],
      ['APLICACAO AUTOMATICA', 'transfer', 'Transferência Conta corrente → Caixa'],
      ['PIX MERCADO BOM PRECO', 'receivable_payment', 'Venda balcão'],
      ['BOLETO PAPELARIA', 'payable_payment', 'Material'],
    ]);
    const entry = (await t.db.platform.query(`SELECT direction, amount_cents, entry_date::text AS d, category_id FROM cash_entries`)).rows[0];
    expect(entry).toEqual({ direction: 'out', amount_cents: '1290', d: D(-1), category_id: outras });
    const tr = (await t.db.platform.query(`SELECT id, from_account_id, to_account_id, amount_cents FROM fin_transfers`)).rows[0];
    expect([tr.from_account_id, tr.to_account_id, tr.amount_cents]).toEqual([cc, caixa, '10000']);

    // no Extrato as baixas conciliadas aparecem como "conciliado"
    const ex = await ok(call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-10)}&to=${D(0)}&accounts=${cc}&status=reconciled`));
    expect(ex.items.map((r: any) => [r.description, r.reconciled])).toEqual([
      ['Material', true], ['Venda balcão', true], ['TARIFA', true], ['Transferência para Caixa', true],
    ]);
    const exPaid = await ok(call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-10)}&to=${D(0)}&accounts=${cc}&status=paid`));
    expect(exPaid.items).toHaveLength(0);
    expect(exPaid.reconciledCount).toBe(0);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-10)}&to=${D(0)}&accounts=${cc}`))).reconciledCount).toBe(4);

    // cancelar o avulso ou a transferência devolve a linha para pendente
    const entryId = (await t.db.platform.query('SELECT id FROM cash_entries')).rows[0].id;
    await ok(call(t.app, s, 'POST', `/api/gestao/fluxo-caixa/lancamentos/${entryId}/cancelar`));
    await ok(call(t.app, s, 'POST', `/api/gestao/fluxo-caixa/transferencias/${tr.id}/cancelar`));
    expect((await view(s, cc)).lines.map((l: any) => l.description).sort()).toEqual(['APLICACAO AUTOMATICA', 'ESTORNO QUALQUER', 'TARIFA']);
  });

  it('não concilia errado: outro valor, outra conta, movimento já usado, sentido trocado; o banco também garante', async () => {
    const { s, cust, caixa, cc } = await setup();
    const e1 = (await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: cc, amountCents: 50_00, date: D(-2), description: 'Depósito' }), 201)).id;
    const e2 = (await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: caixa, amountCents: 70_00, date: D(-2), description: 'Outro' }), 201)).id;
    const rec = (await ok(call(t.app, s, 'POST', '/api/finance/receitas', { issueDate: D(-30), partyId: cust, description: 'Venda', dueDate: D(0), subtotalCents: 80_00, accountId: cc }), 201))[0];
    await importar(s, cc, ofx([
      { id: 'X1', date: D(-2), amount: '50.00', memo: 'DEP A' },
      { id: 'X2', date: D(-2), amount: '50.00', memo: 'DEP B' },
      { id: 'X3', date: D(-2), amount: '70.00', memo: 'DEP C' },
      { id: 'X4', date: D(-1), amount: '-80.00', memo: 'DEBITO' },
    ]));
    const d = await view(s, cc);
    // a mesma sugestão não vai para duas linhas
    expect([line(d, 'DEP A').suggestion?.mid, line(d, 'DEP B').suggestion]).toEqual([e1, null]);
    await ok(act(s, line(d, 'DEP A').id, 'conciliar', { kind: 'cash_entry', id: e1 }));
    expect((await act(s, line(d, 'DEP B').id, 'conciliar', { kind: 'cash_entry', id: e1 })).json().error).toBe('already_matched');
    // movimento de outra conta
    expect((await act(s, line(d, 'DEP C').id, 'conciliar', { kind: 'cash_entry', id: e2 })).json().error).toBe('match_invalid');
    // débito no banco não baixa receita
    expect((await act(s, line(d, 'DEBITO').id, 'baixar', { kind: 'receitas', id: rec.id })).json().error).toBe('match_invalid');
    // linha já conciliada não recebe outra ação
    expect((await act(s, line(d, 'DEP A').id, 'ignorar')).json().error).toBe('not_pending');
    // a garantia está no banco também (mesmo sem passar pela API)
    const asOwner = { tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any;
    await expect(t.db.withAuth(asOwner, (c) => c.query(`UPDATE bank_lines SET status = 'matched', match_kind = 'cash_entry', match_id = $2 WHERE id = $1`, [line(d, 'DEP C').id, e2])))
      .rejects.toThrow(/conciliação inválida/);
    // e o vendedor nem enxerga as linhas do banco
    const vend = await addMember(t.app, s, 'seller');
    expect(await t.db.withAuth({ tenantId: s.tenantId, userId: vend.userId, role: 'seller' } as any, async (c) => (await c.query('SELECT count(*)::int AS n FROM bank_lines')).rows[0].n)).toBe(0);
    // candidatos: só movimentos de entrada da conta, o de valor igual primeiro; busca por texto
    const cand = await ok(call(t.app, s, 'GET', `/api/gestao/conciliacao/linhas/${line(d, 'DEP C').id}/candidatos`));
    expect(cand.movements).toEqual([]);
    expect(cand.titles.map((x: any) => x.description)).toEqual(['Venda']);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/conciliacao/linhas/${line(d, 'DEP C').id}/candidatos?q=nada`))).titles).toEqual([]);
  });

  it('conciliar sugestões: só os casos sem dúvida (um candidato de cada lado, até 3 dias)', async () => {
    const { s, cc } = await setup();
    const entry = (amountCents: number, date: string, description: string) =>
      ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'out', accountId: cc, amountCents, date, description }), 201);
    await entry(30_00, D(-5), 'Tarifa A');
    await entry(40_00, D(-4), 'Tarifa B');
    await entry(20_00, D(-3), 'Dois iguais 1');
    await entry(20_00, D(-3), 'Dois iguais 2');
    await entry(60_00, D(-10), 'Longe demais');
    await importar(s, cc, ofx([
      { id: 'Y1', date: D(-4), amount: '-30.00', memo: 'TAR A' },
      { id: 'Y2', date: D(-4), amount: '-40.00', memo: 'TAR B' },
      { id: 'Y3', date: D(-3), amount: '-20.00', memo: 'IGUAL' },
      { id: 'Y4', date: D(-2), amount: '-60.00', memo: 'LONGE' },
    ]));
    expect(await ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/auto', { accountId: cc }))).toEqual({ matched: 2 });
    expect((await view(s, cc)).lines.map((l: any) => l.description)).toEqual(['IGUAL', 'LONGE']);
    expect(await ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/auto', { accountId: cc }))).toEqual({ matched: 0 });
  });
});
