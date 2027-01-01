import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, brl, dateBR, formatCnpj, useApi, useSubmit } from '../../lib/api';
import { Disponivel, qtyByProduct, useAvailability } from '../../lib/disponivel';
import { CreditBadge, CreditButton, type CreditStatus } from '../credito';
import { PaymentFields, draftBody, draftFrom, draftProblem, todayISO, type PaymentDraft, type PaymentView } from '../cobranca';
import { dayBR } from '../financeiro';

/**
 * Tela do pedido (Lever Gestão › Vendas › Pedidos › pedido): 1 Cliente, 2 Itens, 3 Conclusão.
 * Mostra o que já veio da proposta e pede o que falta para a nota fiscal. Com tudo preenchido,
 * emite a NF-e pelo emissor (Focus NFe) — ou registra a nota emitida em outro sistema — e as
 * parcelas entram em Financeiro › Receitas.
 */
type Tab = 'cliente' | 'itens' | 'conclusao';
interface Pending { key: string; label: string; tab: Tab }
interface Address { zip: string | null; street: string | null; number: string | null; complement: string | null; district: string | null; city: string | null; state: string | null }
interface Detail {
  canEdit: boolean;
  order: {
    id: string; number: number; proposal_id: string; stage_id: string | null; stage_name: string | null; created_at: string; decided_at: string | null;
    nf_model: 'nfe' | 'nfce'; nf_purpose: number; nf_presence: number; cfop: string | null; tracking: string | null;
    extra_info: string | null; internal_notes: string | null; delivery_state: string | null; nf_status: 'pending' | 'issued'; nf_number: number | null;
    nf_series: number | null; nf_key: string | null; nf_issued_on: string | null;
  };
  proposal: {
    id: string; number: number; subtotal_cents: number; discount_cents: number; tax_cents: number; freight_cents: number; total_cents: number;
    owner_name: string | null;
    items: { id: string; product_id: string; sku: string | null; description: string; ncm: string | null; quantity: string; unit_price_cents: string; discount_bp: number; total_cents: string }[];
  };
  lead: { id: string; name: string; company: string | null; email: string | null; phone: string | null; cnpj: string | null };
  customer: null | {
    id: string; name: string; cnpj: string | null; email: string | null; phone: string | null; mobile: string | null; state_registration: string | null;
    contact_name: string | null; address: Address;
    credit: { status: CreditStatus; limit_cents: number | null; used_cents: number; available_cents: number | null };
  };
  payment: PaymentView;
  receivables: { id: string; number: number; installments: number; due_date: string; amount_cents: number; status: string; situation: string }[];
  pending: Pending[];
  emission: null | { status: 'processing' | 'error' | 'authorized'; env: 'homologacao' | 'producao'; message: string | null; attempts: number; sent_at: string | null; has_danfe: boolean; has_xml: boolean };
  fiscal: { configured: boolean; environment: 'homologacao' | 'producao' | null };
}

const PURPOSE: Record<number, string> = { 1: '1 - Normal', 2: '2 - Complementar', 3: '3 - Ajuste', 4: '4 - Devolução' };
const PRESENCE: Record<number, string> = {
  1: 'Operação presencial', 2: 'Pela internet', 3: 'Teleatendimento', 4: 'NFC-e com entrega em domicílio',
  5: 'Presencial, fora do estabelecimento', 9: 'Outros (não presencial)', 0: 'Não se aplica',
};
const CFOPS: [string, string][] = [
  ['5102', 'Venda de mercadoria adquirida ou recebida de terceiros'], ['6102', 'Venda de mercadoria de terceiros (outro estado)'],
  ['5101', 'Venda de produção do estabelecimento'], ['6101', 'Venda de produção (outro estado)'],
  ['5405', 'Venda de mercadoria com ST (substituído)'], ['5949', 'Outra saída não especificada'],
];
const SIT: Record<string, string> = { open: 'Em aberto', overdue: 'Vencida', paid: 'Recebida', canceled: 'Cancelada' };
export const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');

interface CustDraft { email: string; phone: string; mobile: string; cnpj: string; ie: string; ieExempt: boolean }
interface OrderDraft { cfop: string; nfModel: 'nfe' | 'nfce'; nfPurpose: number; nfPresence: number; tracking: string; extraInfo: string; internalNotes: string }
const custFrom = (d: Detail): CustDraft => ({
  email: d.customer?.email ?? '', phone: d.customer?.phone ?? '', mobile: d.customer?.mobile ?? '', cnpj: d.customer?.cnpj ? formatCnpj(d.customer.cnpj) : '',
  ie: d.customer?.state_registration && d.customer.state_registration !== 'ISENTO' ? d.customer.state_registration : '', ieExempt: d.customer?.state_registration === 'ISENTO',
});
const addrFrom = (d: Detail): Record<keyof Address, string> => {
  const a = d.customer?.address;
  return { zip: a?.zip ?? '', street: a?.street ?? '', number: a?.number ?? '', complement: a?.complement ?? '', district: a?.district ?? '', city: a?.city ?? '', state: a?.state ?? '' };
};
const orderFrom = (d: Detail): OrderDraft => ({
  cfop: d.order.cfop ?? '', nfModel: d.order.nf_model, nfPurpose: d.order.nf_purpose, nfPresence: d.order.nf_presence,
  tracking: d.order.tracking ?? '', extraInfo: d.order.extra_info ?? '', internalNotes: d.order.internal_notes ?? '',
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const nfLabel = (m: 'nfe' | 'nfce') => (m === 'nfce' ? 'NFC-e' : 'NF-e');
const keyFmt = (k: string) => k.replace(/(\d{4})(?=\d)/g, '$1 ');

export function PedidoTela({ id, onClose }: { id: string; onClose: () => void }) {
  const det = useApi<Detail>(`/orders/${id}`);
  const fases = useApi<{ id: string; name: string }[]>('/order-stages');
  const [tab, setTab] = useState<Tab>('cliente');
  const [cust, setCust] = useState<CustDraft | null>(null);
  const [addr, setAddr] = useState<Record<keyof Address, string> | null>(null);
  const [ord, setOrd] = useState<OrderDraft | null>(null);
  const [pay, setPay] = useState<PaymentDraft | null>(null);
  const [saved, setSaved] = useState(false);
  const d = det.data;
  useEffect(() => {
    if (!d) return;
    setCust(custFrom(d)); setAddr(addrFrom(d)); setOrd(orderFrom(d)); setPay(draftFrom(d.payment));
  }, [d]);
  const issued = d?.order.nf_status === 'issued';
  // disponível (ED) de cada produto para este pedido (o próprio pedido não conta), até a nota sair
  const av = useAvailability(d && !issued ? d.proposal.items.map((i) => i.product_id) : [], d?.order.proposal_id);
  const wanted = qtyByProduct((d?.proposal.items ?? []).map((i) => ({ productId: i.product_id, quantity: Number(i.quantity) })));
  // nota no emissor aguardando a SEFAZ: os dados da nota e a cobrança travam até a resposta
  const sending = d?.emission?.status === 'processing';
  const locked = issued || sending;
  const ro = !d?.canEdit;
  const dirty = !!d && !!cust && !!addr && !!ord && !!pay && (
    !same(cust, custFrom(d)) || !same(addr, addrFrom(d)) || !same(ord, orderFrom(d)) || (!locked && !same(pay, draftFrom(d.payment))));

  const ensureCustomer = useSubmit(async () => { await api(`/orders/${id}/customer`, { method: 'POST' }); det.reload(); });
  const save = useSubmit(async () => {
    if (!d || !cust || !addr || !ord || !pay) return;
    if (!locked) { const p = draftProblem(pay, d.proposal.total_cents); if (p) { setTab('conclusao'); throw new Error(p); } }
    if (d.customer && !same(cust, custFrom(d))) {
      await api(`/carteira/customers/${d.customer.id}`, { method: 'PATCH', body: {
        email: cust.email.trim() || null, phone: cust.phone.trim() || null, mobile: cust.mobile.trim() || null,
        cnpj: cust.cnpj.trim() || null, stateRegistration: cust.ieExempt ? 'ISENTO' : cust.ie.trim() || null,
      } });
    }
    if (d.customer && !same(addr, addrFrom(d))) {
      await api(`/carteira/customers/${d.customer.id}/address`, { method: 'PUT', body: {
        zip: addr.zip || null, street: addr.street || null, number: addr.number || null, complement: addr.complement || null,
        district: addr.district || null, city: addr.city || null, state: addr.state || null,
      } });
    }
    const base = orderFrom(d);
    const body: Record<string, unknown> = {};
    if (ord.tracking !== base.tracking) body.tracking = ord.tracking || null;
    if (!sending && ord.extraInfo !== base.extraInfo) body.extraInfo = ord.extraInfo || null;
    if (ord.internalNotes !== base.internalNotes) body.internalNotes = ord.internalNotes || null;
    if (!locked) {
      if (ord.cfop !== base.cfop) body.cfop = ord.cfop || null;
      if (ord.nfModel !== base.nfModel) body.nfModel = ord.nfModel;
      if (ord.nfPurpose !== base.nfPurpose) body.nfPurpose = ord.nfPurpose;
      if (ord.nfPresence !== base.nfPresence) body.nfPresence = ord.nfPresence;
      if (pay.mode && !same(pay, draftFrom(d.payment))) body.payment = draftBody(pay);
    }
    if (Object.keys(body).length) await api(`/orders/${id}`, { method: 'PATCH', body });
    det.reload();
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  });
  const stage = useSubmit(async (stageId: string) => { await api(`/orders/${id}/stage`, { method: 'POST', body: { stageId } }); det.reload(); });

  if (det.error) return <div className="stack"><div><button type="button" className="secondary" onClick={onClose}>← Voltar</button></div><div className="error" role="alert">{det.error.message}</div></div>;
  if (!d || !cust || !addr || !ord || !pay) return <div className="muted">Carregando…</div>;
  const name = d.customer?.name ?? d.lead.company ?? d.lead.name;
  const countBy = (t: Tab) => d.pending.filter((p) => p.tab === t).length;
  const setC = <K extends keyof CustDraft>(k: K, v: CustDraft[K]) => setCust({ ...cust, [k]: v });
  const setA = (k: keyof Address, v: string) => setAddr({ ...addr, [k]: v });
  const setO = <K extends keyof OrderDraft>(k: K, v: OrderDraft[K]) => setOrd({ ...ord, [k]: v });
  const submit = (e: FormEvent) => { e.preventDefault(); if (dirty) save.run(); };

  return (
    <form className="ped" onSubmit={submit} aria-labelledby="ped-h">
      <div className="ped-bar">
        <button type="button" className="secondary" onClick={() => { if (!dirty || confirm('Sair sem salvar as alterações?')) onClose(); }}>← Voltar</button>
        <h1 id="ped-h">Pedido nº {d.order.number}</h1>
        {issued
          ? <span className="badge accepted">{nfLabel(d.order.nf_model)} nº {d.order.nf_number} emitida</span>
          : <span className="badge draft">{d.pending.length ? `${d.pending.length} pendência${d.pending.length === 1 ? '' : 's'} para a nota` : 'Pronto para a nota'}</span>}
        <span className="ped-bar-spacer" />
        <Link to={`/app/propostas/${d.proposal.id}`} className="ped-link">Proposta nº {d.proposal.number}</Link>
        {!ro && <button disabled={!dirty || save.busy}>{save.busy ? 'Salvando…' : saved && !dirty ? '✓ Salvo' : 'Salvar'}</button>}
      </div>
      {save.error && <div className="error" role="alert">{save.error}</div>}

      <div className="ped-tabs" role="tablist" aria-label="Etapas do pedido">
        {([['cliente', '1 · Cliente'], ['itens', '2 · Itens'], ['conclusao', '3 · Conclusão']] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" id={`tab-${k}`} aria-selected={tab === k} aria-controls={`panel-${k}`} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {l}{countBy(k) > 0 && <span className="ped-tab-count" aria-label={`${countBy(k)} pendências`}>{countBy(k)}</span>}
          </button>
        ))}
      </div>

      {d.pending.length > 0 && (
        <div className="ped-pending" role="status">
          <b>Falta para a nota fiscal:</b>
          <ul>{d.pending.map((p) => <li key={p.key}><button type="button" className="linklike" onClick={() => setTab(p.tab)}>{p.label}</button></li>)}</ul>
        </div>
      )}

      {tab === 'cliente' && (
        <div id="panel-cliente" role="tabpanel" aria-labelledby="tab-cliente" className="stack">
          <EntregaUf orderId={d.order.id} value={d.order.delivery_state} customerUf={d.customer?.address.state ?? null} onSaved={det.reload} />
          <section className="card ped-sec">
            <div className="ped-sec-head"><h2>Dados do cliente</h2></div>
            {!d.customer ? (
              <div className="stack">
                <p style={{ margin: 0 }}>Este pedido ainda não tem cadastro de cliente. O cadastro nasce com os dados do lead <b>{name}</b>.</p>
                {!ro && <div><button type="button" disabled={ensureCustomer.busy} onClick={() => ensureCustomer.run()}>Criar cadastro do cliente</button></div>}
                {ensureCustomer.error && <div className="error" role="alert">{ensureCustomer.error}</div>}
              </div>
            ) : (
              <div className="ped-fields">
                <div className="fin-field">
                  <span className="fin-label">Cliente <abbr title="obrigatório">*</abbr> <Link to={`/app/carteira/${d.customer.id}`} className="ped-mini">Ficha</Link></span>
                  <div className="cob-static">{d.customer.name}</div>
                </div>
                <div className="ped-credit" aria-label="Situação financeira">
                  <span>Status financeiro: <CreditBadge c={{ status: d.customer.credit.status, limit: d.customer.credit.limit_cents, available: d.customer.credit.available_cents }} /></span>
                  {d.customer.credit.limit_cents !== null && <span>Limite: <b>{brl(d.customer.credit.limit_cents)}</b></span>}
                  {d.customer.credit.available_cents !== null && <span>Disponível: <b>{brl(d.customer.credit.available_cents)}</b></span>}
                  <CreditButton orderId={d.order.id} customerId={d.customer.id} status={d.customer.credit.status} />
                </div>
                <div className="fin-field">
                  <span className="fin-label">Contato <Link to={`/app/carteira/${d.customer.id}?aba=contatos`} className="ped-mini">Editar</Link></span>
                  <div className="cob-static">{d.customer.contact_name ?? <span className="muted">Nenhum contato na ficha</span>}</div>
                </div>
                <Field id="pc-email" label="E-mail"><input id="pc-email" type="email" maxLength={200} disabled={ro} value={cust.email} onChange={(e) => setC('email', e.target.value)} /></Field>
                <Field id="pc-mobile" label="Celular"><input id="pc-mobile" type="tel" maxLength={40} disabled={ro} value={cust.mobile} onChange={(e) => setC('mobile', e.target.value)} /></Field>
                <Field id="pc-phone" label="Telefone"><input id="pc-phone" type="tel" maxLength={40} disabled={ro} value={cust.phone} onChange={(e) => setC('phone', e.target.value)} /></Field>
                <Field id="pc-cnpj" label="CNPJ ou CPF" req missing={d.pending.some((p) => p.key === 'cnpj')}>
                  <input id="pc-cnpj" maxLength={20} disabled={ro} value={cust.cnpj} onChange={(e) => setC('cnpj', e.target.value)} autoCapitalize="characters" spellCheck={false} />
                </Field>
                <Field id="pc-ie" label="Inscrição estadual (IE)" missing={d.pending.some((p) => p.key === 'ie')}>
                  <div className="ped-ie">
                    <input id="pc-ie" inputMode="numeric" maxLength={20} disabled={ro || cust.ieExempt} value={cust.ieExempt ? 'ISENTO' : cust.ie} onChange={(e) => setC('ie', e.target.value)} />
                    <label className="ped-check"><input type="checkbox" disabled={ro} checked={cust.ieExempt} onChange={(e) => setC('ieExempt', e.target.checked)} /> Isento</label>
                  </div>
                </Field>
              </div>
            )}
          </section>
          {d.customer && (
            <section className="card ped-sec">
              <div className="ped-sec-head"><h2>Endereço de faturamento</h2>{d.pending.some((p) => p.key === 'address') && <span className="badge rec-overdue">incompleto</span>}</div>
              <div className="ped-fields ped-addr">
                <Field id="pa-zip" label="CEP" req><input id="pa-zip" inputMode="numeric" maxLength={9} disabled={ro} value={addr.zip} onChange={(e) => setA('zip', e.target.value)} /></Field>
                <Field id="pa-street" label="Rua" req wide><input id="pa-street" maxLength={160} disabled={ro} value={addr.street} onChange={(e) => setA('street', e.target.value)} /></Field>
                <Field id="pa-number" label="Número" req><input id="pa-number" maxLength={20} disabled={ro} value={addr.number} onChange={(e) => setA('number', e.target.value)} /></Field>
                <Field id="pa-comp" label="Complemento"><input id="pa-comp" maxLength={80} disabled={ro} value={addr.complement} onChange={(e) => setA('complement', e.target.value)} /></Field>
                <Field id="pa-district" label="Bairro" req><input id="pa-district" maxLength={80} disabled={ro} value={addr.district} onChange={(e) => setA('district', e.target.value)} /></Field>
                <Field id="pa-city" label="Cidade" req><input id="pa-city" maxLength={80} disabled={ro} value={addr.city} onChange={(e) => setA('city', e.target.value)} /></Field>
                <Field id="pa-uf" label="UF" req>
                  <select id="pa-uf" disabled={ro} value={addr.state} onChange={(e) => setA('state', e.target.value)}>
                    <option value="">—</option>{UFS.map((u) => <option key={u}>{u}</option>)}
                  </select>
                </Field>
              </div>
            </section>
          )}
          <section className="card ped-sec">
            <div className="ped-sec-head"><h2>Fase</h2><small className="muted">Fase do processo</small></div>
            <div className="ped-fields">
              <Field id="po-track" label="Rastreio"><input id="po-track" maxLength={80} disabled={ro} value={ord.tracking} onChange={(e) => setO('tracking', e.target.value)} /></Field>
              <Field id="po-stage" label="Fase">
                <select id="po-stage" disabled={stage.busy} value={d.order.stage_id ?? fases.data?.[0]?.id ?? ''} onChange={(e) => stage.run(e.target.value)}>
                  {(fases.data ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </Field>
            </div>
            {stage.error && <div className="error" role="alert">{stage.error}</div>}
          </section>
        </div>
      )}

      {tab === 'itens' && (
        <div id="panel-itens" role="tabpanel" aria-labelledby="tab-itens" className="stack">
          <section className="card ped-sec">
            <div className="ped-fields">
              <Field id="pi-cfop" label="CFOP principal" req wide missing={d.pending.some((p) => p.key === 'cfop')}>
                <input id="pi-cfop" list="pi-cfops" inputMode="numeric" maxLength={4} disabled={ro || locked} placeholder="Ex.: 5102" value={ord.cfop}
                  onChange={(e) => setO('cfop', e.target.value.replace(/\D/g, ''))} />
                <datalist id="pi-cfops">{CFOPS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</datalist>
                <small className="muted">{CFOPS.find(([c]) => c === ord.cfop)?.[1] ?? '5102 é a venda comum de mercadoria de terceiros dentro do estado.'}</small>
              </Field>
              <fieldset className="fin-field ped-model" disabled={ro || locked}>
                <legend className="fin-label">Documento</legend>
                <div className="seg">
                  <button type="button" className={ord.nfModel === 'nfe' ? 'on' : ''} aria-pressed={ord.nfModel === 'nfe'} onClick={() => setO('nfModel', 'nfe')}>NF-e</button>
                  <button type="button" className={ord.nfModel === 'nfce' ? 'on' : ''} aria-pressed={ord.nfModel === 'nfce'} onClick={() => setO('nfModel', 'nfce')}>NFC-e</button>
                </div>
              </fieldset>
            </div>
          </section>
          <div className="table-wrap">
            <table className="rtable ped-items">
              <thead><tr><th>Cód.</th><th>Descrição</th><th>NCM</th><th className="num">Qtd.</th><th className="num">Unitário</th><th className="num">Valor</th><th className="num">Desconto</th><th className="num">Total</th></tr></thead>
              <tbody>
                {d.proposal.items.map((i) => {
                  const gross = Math.round(Number(i.unit_price_cents) * Number(i.quantity));
                  return (
                    <tr key={i.id}>
                      <td data-label="Cód.">{i.sku ?? '—'}</td>
                      <td className="cell-main">{i.description}{av && <Disponivel av={av} productId={i.product_id} wanted={wanted.get(i.product_id) ?? 0} />}</td>
                      <td data-label="NCM">{i.ncm ?? <Link to="/app/produtos" className="ped-missing">falta NCM</Link>}</td>
                      <td data-label="Qtd." className="num">{Number(i.quantity)}</td>
                      <td data-label="Unitário" className="num">{brl(i.unit_price_cents)}</td>
                      <td data-label="Valor" className="num">{brl(gross)}</td>
                      <td data-label="Desconto" className="num">{i.discount_bp ? `${i.discount_bp / 100}%` : brl(0)}</td>
                      <td data-label="Total" className="num cell-total"><b>{brl(i.total_cents)}</b></td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr><td colSpan={8}>Quantidade total: {d.proposal.items.reduce((a, i) => a + Number(i.quantity), 0)}</td></tr></tfoot>
            </table>
          </div>
          <div className="ped-totals" role="group" aria-label="Totais">
            <div><small>Subtotal</small><b>{brl(d.proposal.subtotal_cents)}</b></div>
            <div><small>Frete</small><b>{brl(d.proposal.freight_cents)}</b></div>
            <div><small>Impostos por fora</small><b>{brl(d.proposal.tax_cents)}</b></div>
            <div><small>Descontos</small><b>{brl(d.proposal.discount_cents)}</b></div>
            <div className="ped-total-final"><small>Total final</small><b>{brl(d.proposal.total_cents)}</b></div>
          </div>
          <small className="muted">Os itens e valores vêm da proposta nº {d.proposal.number}. Para mudar NCM, edite o produto em Produtos.</small>
        </div>
      )}

      {tab === 'conclusao' && (
        <div id="panel-conclusao" role="tabpanel" aria-labelledby="tab-conclusao" className="stack">
          <section className="card ped-sec">
            <div className="ped-sec-head"><h2>Situação</h2>
              {issued ? <span className="badge accepted">{nfLabel(d.order.nf_model)} emitida</span> : <span className="badge draft">Emitir {nfLabel(ord.nfModel)}</span>}
            </div>
            <div className="ped-fields">
              <Field id="pn-purpose" label="Finalidade">
                <select id="pn-purpose" disabled={ro || locked} value={ord.nfPurpose} onChange={(e) => setO('nfPurpose', Number(e.target.value))}>
                  {Object.entries(PURPOSE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </Field>
              <Field id="pn-presence" label="Esta operação será">
                <select id="pn-presence" disabled={ro || locked} value={ord.nfPresence} onChange={(e) => setO('nfPresence', Number(e.target.value))}>
                  {Object.entries(PRESENCE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </Field>
            </div>
          </section>
          <section className="card ped-sec">
            <div className="ped-sec-head"><h2>Dados de conclusão</h2><small className="muted">Cobrança: vira as parcelas em Receitas quando a nota é registrada</small></div>
            <PaymentFields value={pay} onChange={setPay} totalCents={d.proposal.total_cents} sellerName={d.proposal.owner_name} disabled={ro || locked}
              statuses={d.receivables.filter((r) => r.status !== 'canceled').map((r) => ({ number: r.number, situation: r.situation, label: SIT[r.situation] ?? r.situation }))} />
            {issued && d.receivables.length > 0 && <Link to="/app/gestao/financeiro/receitas" className="ped-mini">Ver em Financeiro › Receitas →</Link>}
          </section>
          <section className="card ped-sec">
            <div className="ped-sec-head"><h2>Outras informações</h2></div>
            <div className="ped-fields">
              <Field id="pn-extra" label="Informação complementar (sai na nota)" wide>
                <textarea id="pn-extra" rows={3} maxLength={5000} disabled={ro || sending} value={ord.extraInfo} onChange={(e) => setO('extraInfo', e.target.value)}
                  placeholder={d.customer?.email ? `Ex.: Email: ${d.customer.email}` : 'Ex.: pedido de compra do cliente, dados de entrega'} />
              </Field>
              <Field id="pn-internal" label="Observações internas (não saem na nota)" wide>
                <textarea id="pn-internal" rows={3} maxLength={5000} disabled={ro} value={ord.internalNotes} onChange={(e) => setO('internalNotes', e.target.value)} />
              </Field>
            </div>
          </section>
          <NotaFiscal d={d} dirty={dirty} onDone={det.reload} />
        </div>
      )}
    </form>
  );
}

function Field({ id, label, req, wide, missing, children }: { id: string; label: string; req?: boolean; wide?: boolean; missing?: boolean; children: React.ReactNode }) {
  return (
    <div className={`fin-field ${wide ? 'fin-wide' : ''} ${missing ? 'ped-miss' : ''}`}>
      <label htmlFor={id}>{label}{req && <> <abbr title="obrigatório">*</abbr></>}{missing && <span className="ped-miss-tag"> falta</span>}</label>
      {children}
    </div>
  );
}

/** Arquivos da nota (DANFE e XML), baixados pelo servidor. */
function NotaArquivos({ d }: { d: Detail }) {
  const e = d.emission;
  if (!e || (!e.has_danfe && !e.has_xml)) return null;
  const test = e.env === 'homologacao';
  return (
    <div className="ped-nf-files">
      {e.has_danfe && <a className="ped-file" href={`/api/orders/${d.order.id}/nfe/danfe`} download>⬇ DANFE (PDF){test ? ' de teste' : ''}</a>}
      {e.has_xml && <a className="ped-file" href={`/api/orders/${d.order.id}/nfe/xml`} download>⬇ XML{test ? ' de teste' : ''}</a>}
    </div>
  );
}

const POLL_MS = 4000;
const POLL_MAX = 30; // ~2 minutos; depois, só no botão

/**
 * Nota fiscal do pedido: o que falta; a emissão pelo emissor (enviar, acompanhar a SEFAZ,
 * baixar DANFE/XML); ou o registro da nota emitida em outro sistema.
 */
function NotaFiscal({ d, dirty, onDone }: { d: Detail; dirty: boolean; onDone: () => void }) {
  const label = nfLabel(d.order.nf_model);
  const em = d.emission;
  const processing = em?.status === 'processing';
  const emit = useSubmit(async () => {
    const prod = d.fiscal.environment === 'producao';
    if (prod && !confirm(`Emitir a ${label} do pedido ${d.order.number} em PRODUÇÃO? A nota vale de verdade e só pode ser desfeita por cancelamento.`)) return;
    await api(`/orders/${d.order.id}/nfe`, { method: 'POST', body: {} });
    onDone();
  });
  const refresh = useSubmit(async () => { await api(`/orders/${d.order.id}/nfe/refresh`, { method: 'POST', body: {} }); onDone(); });

  // Em processamento: consulta sozinho de tempos em tempos
  const [polls, setPolls] = useState(0);
  useEffect(() => { if (!processing) setPolls(0); }, [processing]);
  useEffect(() => {
    if (!processing || !d.canEdit || polls >= POLL_MAX) return;
    const t = setTimeout(() => {
      setPolls((n) => n + 1);
      api(`/orders/${d.order.id}/nfe/refresh`, { method: 'POST', body: {} }).then(onDone, () => undefined);
    }, POLL_MS);
    return () => clearTimeout(t);
  }, [processing, polls, d.canEdit, d.order.id, onDone]);

  if (d.order.nf_status === 'issued') {
    return (
      <section className="card ped-sec ped-nf ok" aria-labelledby="nf-h">
        <div className="ped-sec-head"><h2 id="nf-h">✓ {label} {em?.status === 'authorized' ? 'autorizada' : 'registrada'}</h2></div>
        <dl className="prop-pay-dl">
          <div><dt>Número</dt><dd>{d.order.nf_number}</dd></div>
          <div><dt>Série</dt><dd>{d.order.nf_series}</dd></div>
          <div><dt>Emissão</dt><dd>{dayBR(d.order.nf_issued_on)}</dd></div>
          <div className="wide"><dt>Chave de acesso</dt><dd className="ped-key">{keyFmt(d.order.nf_key ?? '')}</dd></div>
        </dl>
        <NotaArquivos d={d} />
        <small className="muted">{d.receivables.filter((r) => r.status !== 'canceled').length} parcela(s) em Financeiro › Receitas.</small>
      </section>
    );
  }

  const testAuthorized = em?.status === 'authorized' && em.env === 'homologacao';
  return (
    <section className="card ped-sec ped-nf" aria-labelledby="nf-h">
      <div className="ped-sec-head">
        <h2 id="nf-h">Nota fiscal</h2>
        {d.fiscal.configured && (
          <span className={`ped-env ${d.fiscal.environment}`}>{d.fiscal.environment === 'producao' ? 'Emissor: produção' : 'Emissor: homologação (teste)'}</span>
        )}
      </div>

      {processing && (
        <div className="ped-nf-status wait" role="status">
          <b><span className="ped-spin" aria-hidden /> Enviada à SEFAZ — aguardando a autorização…</b>
          {em?.message && <p>{em.message}</p>}
          {d.canEdit && (
            <div><button type="button" className="secondary" disabled={refresh.busy} onClick={() => refresh.run()}>{refresh.busy ? 'Consultando…' : 'Atualizar'}</button></div>
          )}
          {refresh.error && <div className="error" role="alert">{refresh.error}</div>}
        </div>
      )}
      {em?.status === 'error' && (
        <div className="ped-nf-status err" role="alert">
          <b>A nota não foi autorizada</b>
          <p>{em.message}</p>
          <small>Corrija o que a SEFAZ apontou, salve e emita de novo.</small>
        </div>
      )}
      {testAuthorized && (
        <div className="ped-nf-status test" role="status">
          <b>✓ Nota de teste autorizada</b>
          <p>{em!.message}</p>
          <NotaArquivos d={d} />
        </div>
      )}

      {processing ? null : d.pending.length > 0 ? (
        <p className="muted" style={{ margin: 0 }}>Complete o que falta (lista no topo) para emitir a nota.</p>
      ) : !d.canEdit ? (
        <p className="muted" style={{ margin: 0 }}>Gerente ou administrador emite a nota.</p>
      ) : d.fiscal.configured ? (
        <>
          <p style={{ margin: 0 }}>
            Tudo pronto para a {label}. A nota vai para a SEFAZ pelo emissor; autorizada, as parcelas entram em Receitas.
            {d.fiscal.environment === 'homologacao' && ' Em homologação a nota é de teste, sem valor fiscal, e nada é lançado.'}
            {dirty && <b> Salve as alterações antes.</b>}
          </p>
          {emit.error && <div className="error" role="alert">{emit.error}</div>}
          <div>
            <button type="button" disabled={emit.busy || dirty} onClick={() => emit.run()}>
              {emit.busy ? 'Enviando…' : em?.status === 'error' ? `Emitir ${label} de novo` : d.fiscal.environment === 'producao' ? `Emitir ${label}` : `Emitir ${label} de teste`}
            </button>
          </div>
        </>
      ) : (
        <p style={{ margin: 0 }}>
          Tudo pronto para a {label}. Para emitir daqui, conecte o emissor em{' '}
          <Link to="/app/gestao/fiscal/emissor">Fiscal › Emissor de NF-e</Link> (proprietário ou administrador).
        </p>
      )}

      {!processing && d.pending.length === 0 && d.canEdit && <RegistroManual d={d} dirty={dirty} onDone={onDone} open={!d.fiscal.configured} />}
      <small className="muted">Pedido de {dateBR(d.order.decided_at ?? d.order.created_at)}.</small>
    </section>
  );
}

/** Nota emitida em outro sistema: registra número, série, chave e data. */
function RegistroManual({ d, dirty, onDone, open }: { d: Detail; dirty: boolean; onDone: () => void; open: boolean }) {
  const [number, setNumber] = useState('');
  const [series, setSeries] = useState('1');
  const [key, setKey] = useState('');
  const [issuedOn, setIssuedOn] = useState(todayISO());
  const digits = key.replace(/\D/g, '');
  // Da chave saem modelo, série e número: preenche os campos ao colar
  const fromKey = useMemo(() => (digits.length === 44 ? { series: String(Number(digits.slice(22, 25))), number: String(Number(digits.slice(25, 34))) } : null), [digits]);
  useEffect(() => { if (fromKey) { setSeries(fromKey.series); setNumber(fromKey.number); } }, [fromKey]);
  const reg = useSubmit(async () => {
    await api(`/orders/${d.order.id}/invoice`, { method: 'POST', body: { number: Number(number), series: Number(series), key: digits, issuedOn } });
    onDone();
  });
  const label = nfLabel(d.order.nf_model);
  return (
    <details className="ped-nf-manual" open={open}>
      <summary>{open ? `Registrar ${label} emitida em outro sistema` : `Já emitiu em outro sistema? Registre a ${label}`}</summary>
      <div className="ped-fields ped-nf-fields">
        <Field id="nf-key" label="Chave de acesso (44 dígitos)" req wide>
          <input id="nf-key" inputMode="numeric" maxLength={60} value={key} onChange={(e) => setKey(e.target.value)} placeholder="Cole a chave da nota" spellCheck={false} />
          <small className={digits.length && digits.length !== 44 ? 'error' : 'muted'}>{digits.length}/44 dígitos</small>
        </Field>
        <Field id="nf-num" label="Número" req><input id="nf-num" inputMode="numeric" maxLength={9} value={number} onChange={(e) => setNumber(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field id="nf-ser" label="Série" req><input id="nf-ser" inputMode="numeric" maxLength={3} value={series} onChange={(e) => setSeries(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field id="nf-on" label="Data de emissão" req><input id="nf-on" type="date" max={todayISO()} value={issuedOn} onChange={(e) => setIssuedOn(e.target.value)} /></Field>
      </div>
      {reg.error && <div className="error" role="alert">{reg.error}</div>}
      <div>
        <button type="button" className="secondary" disabled={reg.busy || dirty || digits.length !== 44 || !number || series === '' || !issuedOn} onClick={() => reg.run()}>
          {reg.busy ? 'Registrando…' : `Registrar ${label} emitida`}
        </button>
      </div>
    </details>
  );
}

/**
 * UF de entrega do pedido (campo próprio para o BI, no lugar de "entrega MG" na observação).
 * Nasce com a UF do cliente; muda aqui e salva na hora. Vendedor também pode (só nos pedidos dele).
 */
function EntregaUf({ orderId, value, customerUf, onSaved }: { orderId: string; value: string | null; customerUf: string | null; onSaved: () => void }) {
  const save = useSubmit(async (uf: string | null) => {
    await api(`/orders/${orderId}/delivery-state`, { method: 'PUT', body: { deliveryState: uf } });
    onSaved();
  });
  return (
    <section className="card ped-sec" aria-labelledby="ped-entrega-h">
      <div className="ped-sec-head"><h2 id="ped-entrega-h">Entrega</h2></div>
      <div className="ped-fields">
        <div className="fin-field">
          <label className="fin-label" htmlFor="po-uf-entrega">UF de entrega</label>
          <select id="po-uf-entrega" value={value ?? ''} disabled={save.busy} onChange={(e) => save.run(e.target.value || null)}>
            <option value="">— não informada —</option>
            {UFS.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: '.85rem', alignSelf: 'center' }}>
          Estado para onde o pedido vai. Aparece no filtro da lista e na exportação para o BI (coluna <code>uf_entrega</code>);
          não precisa mais escrever “entrega MG” na observação.
          {!value && customerUf && (
            <> {' '}<button type="button" className="linklike" disabled={save.busy} onClick={() => save.run(customerUf)}>Usar a UF do cliente ({customerUf})</button></>
          )}
        </p>
      </div>
      {save.error && <div className="error" role="alert">{save.error}</div>}
    </section>
  );
}
