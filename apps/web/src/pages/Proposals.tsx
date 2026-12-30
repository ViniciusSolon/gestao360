import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, brl, can, dateBR, formatCnpj, PROPOSAL_STATUS, TEMPERATURE, TEMPERATURE_ICON, toCents, useApi, useIdempotencyKey, usePagedApi, useSubmit } from '../lib/api';
import { Disponivel, qtyByProduct, useAvailability } from '../lib/disponivel';
import { LoadMore } from '../lib/LoadMore';
import { useSession } from '../lib/session';
import { useLostReason } from '../lib/lostReason';
import { ProductPicker } from '../lib/ProductPicker';
import { PaymentFields, draftBody, draftFrom, draftProblem, emptyDraft, type PaymentDraft, type PaymentView } from '../gestao/cobranca';
import { dayBR } from '../gestao/financeiro';

function Temp({ t }: { t: string | null }) {
  if (!t) return <span className="muted">—</span>;
  return <span className={`temp temp-${t}`}><span aria-hidden>{TEMPERATURE_ICON[t]}</span> {TEMPERATURE[t]}</span>;
}

export function Proposals() {
  const { me } = useSession();
  const [status, setStatus] = useState('');
  const [owner, setOwner] = useState('');
  const [temp, setTemp] = useState('');
  const [q, setQ] = useState('');
  const [qDebounced, setQDebounced] = useState('');
  const [createdFrom, setCreatedFrom] = useState('');
  const [createdTo, setCreatedTo] = useState('');
  const [closeFrom, setCloseFrom] = useState('');
  const [closeTo, setCloseTo] = useState('');
  useEffect(() => { const t = setTimeout(() => setQDebounced(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  const qs = new URLSearchParams(Object.entries({ status, ownerId: owner, temperature: temp, q: qDebounced, createdFrom, createdTo, closeFrom, closeTo }).filter(([, v]) => v)).toString();
  const hasDates = !!(createdFrom || createdTo || closeFrom || closeTo);
  const paged = usePagedApi<any>(`/proposals${qs ? `?${qs}` : ''}`);
  const { data, loading } = paged;
  const users = useApi<any[]>('/users');
  const isMgr = can(me.user.role, 'manager');
  const total = (data ?? []).reduce((a, p) => a + Number(p.total_cents), 0);
  return (
    <div>
      <div className="row between"><h1>Propostas</h1><div className="row">{can(me.user.role, 'admin') && <Link to="/app/propostas/modelo"><button className="secondary">🎨 Modelo da proposta</button></Link>}<Link to="/app/propostas/nova"><button>Nova proposta</button></Link></div></div>
      <div className="filters-bar">
        <input type="search" placeholder="Cliente, empresa ou CNPJ" aria-label="Buscar por cliente, empresa ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Situação" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Todas as situações</option>
          {Object.entries(PROPOSAL_STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        {isMgr && (
          <select aria-label="Responsável" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Todos os responsáveis</option>
            {users.data?.filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        )}
        <select aria-label="Temperatura" value={temp} onChange={(e) => setTemp(e.target.value)}>
          <option value="">Todas as temperaturas</option>
          {Object.entries(TEMPERATURE).map(([k, v]) => <option key={k} value={k}>{TEMPERATURE_ICON[k]} {v}</option>)}
        </select>
      </div>
      <div className="filters-bar dates">
        <fieldset className="range">
          <legend>Criada em</legend>
          <input type="date" aria-label="Criada a partir de" value={createdFrom} onChange={(e) => setCreatedFrom(e.target.value)} />
          <span aria-hidden>até</span>
          <input type="date" aria-label="Criada até" value={createdTo} min={createdFrom || undefined} onChange={(e) => setCreatedTo(e.target.value)} />
        </fieldset>
        <fieldset className="range">
          <legend>Previsão de fechamento</legend>
          <input type="date" aria-label="Previsão a partir de" value={closeFrom} onChange={(e) => setCloseFrom(e.target.value)} />
          <span aria-hidden>até</span>
          <input type="date" aria-label="Previsão até" value={closeTo} min={closeFrom || undefined} onChange={(e) => setCloseTo(e.target.value)} />
        </fieldset>
        {hasDates && <button type="button" className="secondary sm" onClick={() => { setCreatedFrom(''); setCreatedTo(''); setCloseFrom(''); setCloseTo(''); }}>Limpar datas</button>}
        <span className="muted filters-sum">{loading ? 'Carregando…' : `${data?.length ?? 0} proposta(s) · ${brl(total)}`}</span>
      </div>
      <div className="table-scroll">
        <table className="rtable">
          <thead><tr><th>Nº</th><th>Cliente</th><th>Responsável</th><th>Situação</th><th>Temperatura</th><th>Previsão de fechamento</th><th>Criada em</th><th className="num">Total</th><th><span className="sr-only">Ações</span></th></tr></thead>
          <tbody>
            {(data ?? []).map((p) => (
              <tr key={p.id}>
                <td className="cell-kicker"><Link to={`/app/propostas/${p.id}`} className="row-link">#{p.number}</Link></td>
                <td className="cell-main">{p.lead_name}{p.company ? ` — ${p.company}` : ''}{p.cnpj && <small className="muted cell-sub">CNPJ {formatCnpj(p.cnpj)}</small>}</td>
                <td data-label="Responsável">{p.owner_name ?? '—'}</td>
                <td data-label="Situação"><span className={`badge ${p.status}`}>{PROPOSAL_STATUS[p.status] ?? p.status}</span></td>
                <td data-label="Temperatura"><Temp t={p.temperature} /></td>
                <td data-label="Previsão">{dateBR(p.expected_close_date)}</td>
                <td data-label="Criada em">{dateBR(p.created_at)}</td>
                <td className="num cell-total">{brl(p.total_cents)}</td>
                <td className="cell-actions">
                  {(p.status === 'draft' || p.status === 'sent') && (
                    <Link to={`/app/propostas/${p.id}/editar`} aria-label={`Editar proposta nº ${p.number}`}><button type="button" tabIndex={-1} className="secondary sm">✎ Editar</button></Link>
                  )}
                </td>
              </tr>
            ))}
            {data && !data.length && <tr><td colSpan={9} className="muted">Nenhuma proposta com estes filtros.</td></tr>}
          </tbody>
        </table>
        <LoadMore p={paged} shown={data?.length ?? 0} noun="propostas" />
      </div>
    </div>
  );
}

interface Item { productId: string; quantity: string; discountPercent: string }

/** Itens da proposta; antes do aceite, com o disponível (ED) de cada produto. */
function ProposalItems({ p }: { p: any }) {
  const open = p.status === 'draft' || p.status === 'sent' || (p.status === 'accepted' && p.order && p.order.nf_status !== 'issued');
  const items = p.items as any[];
  const av = useAvailability(open ? items.map((i) => i.product_id) : [], p.status === 'accepted' ? p.id : undefined);
  const wanted = qtyByProduct(items.map((i) => ({ productId: i.product_id, quantity: Number(i.quantity) })));
  return (
    <table>
      <thead><tr><th>Item</th><th className="num">Qtd.</th><th className="num">Unitário</th><th className="num">Desc.</th><th className="num">Total</th></tr></thead>
      <tbody>{items.map((i) => (
        <tr key={i.id}>
          <td>{i.description}{av && <><br /><Disponivel av={av} productId={i.product_id} wanted={wanted.get(i.product_id) ?? 0} /></>}</td>
          <td className="num">{Number(i.quantity)}</td><td className="num">{brl(i.unit_price_cents)}</td><td className="num">{i.discount_bp / 100}%</td><td className="num">{brl(i.total_cents)}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

export function ProposalNew() {
  return <ProposalForm />;
}

/** Editar a proposta já criada (rascunho ou enviada). Aceita ou recusada só pode ser vista. */
export function ProposalEdit() {
  const { id } = useParams();
  const { data: p, error } = useApi<any>(`/proposals/${id}`);
  if (error) return <div className="error">{error.message}</div>;
  if (!p) return <div className="muted">Carregando…</div>;
  if (p.status !== 'draft' && p.status !== 'sent') {
    return (
      <div className="stack">
        <h1>Proposta #{p.number}</h1>
        <div className="info-box">{p.status === 'accepted' ? 'Esta proposta já foi aceita e virou pedido: os itens e valores não mudam mais.' : 'Esta proposta foi recusada e não pode ser editada. Crie uma nova proposta para o lead.'}</div>
        <div><Link to={`/app/propostas/${p.id}`}>Voltar para a proposta</Link></div>
      </div>
    );
  }
  return <ProposalForm editing={p} />;
}

const dateOnly = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : '');
const centsInput = (c: number | string | null | undefined) => (c ? (Number(c) / 100).toFixed(2).replace('.', ',') : '');
const numInput = (v: number | string) => String(Number(v)).replace('.', ',');

function ProposalForm({ editing }: { editing?: any }) {
  const [params] = useSearchParams();
  const nav = useNavigate();
  // Todos os leads (abertos primeiro); o lead vindo do card aparece sempre, mesmo ganho/perdido
  const leads = useApi<any[]>('/leads');
  const products = useApi<any[]>('/products?active=true');
  const [leadId, setLeadId] = useState(editing?.lead_id ?? params.get('leadId') ?? '');
  const stageId = editing ? null : params.get('stageId');
  const [items, setItems] = useState<Item[]>(
    editing ? editing.items.map((i: any) => ({ productId: i.product_id, quantity: numInput(i.quantity), discountPercent: numInput(i.discount_bp / 100) }))
      : [{ productId: '', quantity: '1', discountPercent: '0' }],
  );
  const [freight, setFreight] = useState(centsInput(editing?.freight_cents));
  const [paymentTerms, setPaymentTerms] = useState(editing?.payment_terms ?? '');
  const [validUntil, setValidUntil] = useState(dateOnly(editing?.valid_until));
  const [expectedClose, setExpectedClose] = useState(dateOnly(editing?.expected_close_date));
  const [temperature, setTemperature] = useState(editing?.temperature ?? '');
  const { me } = useSession();
  const [ownerId, setOwnerId] = useState(editing?.owner_id ?? me.user.id);
  const users = useApi<any[]>('/users');
  const idem = useIdempotencyKey();
  const [pay, setPay] = useState<PaymentDraft>(() => (editing?.payment?.mode ? draftFrom(editing.payment) : emptyDraft()));

  // Na edição, o produto que já estava na proposta fica com o preço e os impostos da época
  const kept = useMemo(() => new Map<string, any>((editing?.items ?? []).map((i: any) => [i.product_id, { ...i, id: i.product_id, name: i.description, price_cents: i.unit_price_cents }])), [editing]);
  const catalog = useMemo(() => {
    const active = new Map((products.data ?? []).map((p) => [p.id, p]));
    const fromProposal = [...kept.values()].map((k) => ({ ...k, sku: active.get(k.id)?.sku ?? '', note: 'preço da proposta' }));
    return [...fromProposal, ...(products.data ?? []).filter((p) => !kept.has(p.id))];
  }, [products.data, kept]);

  // Prévia apenas visual. O total oficial é recalculado no servidor com os preços do cadastro.
  const preview = useMemo(() => {
    const byId = new Map(catalog.map((p) => [p.id, p]));
    return items.reduce((sum, it) => {
      const p = byId.get(it.productId);
      if (!p) return sum;
      const gross = Number(p.price_cents) * Number(it.quantity.replace(',', '.') || 0);
      const net = gross * (1 - Number(it.discountPercent.replace(',', '.') || 0) / 100);
      // Por fora: outros + IPI; CBS/IBS/IS só a partir de 2027 (2026 é fase de teste). ICMS e PIS/COFINS já estão no preço.
      const reform = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'America/Sao_Paulo' }).format(new Date())) >= 2027;
      const addedBp = (p.tax_rate_bp ?? 0) + (p.ipi_bp ?? 0) + (reform ? (p.cbs_bp ?? 0) + (p.ibs_bp ?? 0) + (p.is_bp ?? 0) : 0);
      return sum + net * (1 + addedBp / 10000);
    }, freight ? toCents(freight) || 0 : 0);
  }, [items, catalog, freight]);

  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const payProblem = draftProblem(pay, Math.round(preview));
    if (payProblem) throw new Error(payProblem);
    if (editing) {
      await api(`/proposals/${editing.id}`, {
        method: 'PUT',
        body: {
          items: items.map((i) => ({ productId: i.productId, quantity: Number(i.quantity.replace(',', '.')), discountPercent: Number(i.discountPercent.replace(',', '.') || 0) })),
          freightCents: freight ? toCents(freight) : 0,
          paymentTerms: paymentTerms || null,
          ...(draftBody(pay) ? { payment: draftBody(pay) } : {}),
          validUntil: validUntil || null,
          notes: editing.notes ?? null,
          expectedCloseDate: expectedClose || null,
          temperature: temperature || null,
          ownerId,
        },
      });
      nav(`/app/propostas/${editing.id}`);
      return;
    }
    const p = await api('/proposals', {
      method: 'POST',
      idempotencyKey: idem.key(), // mesma chave em reenvios desta operação
      body: {
        leadId,
        items: items.map((i) => ({ productId: i.productId, quantity: Number(i.quantity.replace(',', '.')), discountPercent: Number(i.discountPercent.replace(',', '.')) })),
        freightCents: freight ? toCents(freight) : 0,
        paymentTerms: paymentTerms || null,
        payment: draftBody(pay),
        validUntil: validUntil || null,
        expectedCloseDate: expectedClose || null,
        temperature: temperature || null,
        ownerId,
      },
    });
    idem.renew();
    // Veio do funil (popup "Vincular proposta"): a proposta já entra na etapa para onde o lead foi arrastado
    if (stageId) {
      try {
        await api(`/proposals/${p.id}/stage`, { method: 'POST', body: { stageId } });
      } catch (err) {
        nav(`/app/propostas/${p.id}`, { state: { stageError: (err as Error).message } });
        return;
      }
    }
    nav(`/app/propostas/${p.id}`);
  });

  const setItem = (i: number, k: keyof Item, v: string) => setItems(items.map((it, j) => (j === i ? { ...it, [k]: v } : it)));
  const av = useAvailability(items.map((i) => i.productId));
  const wanted = qtyByProduct(items.map((i) => ({ productId: i.productId, quantity: Number(i.quantity.replace(',', '.')) })));
  return (
    <form className="stack" onSubmit={submit.run}>
      <h1>{editing ? `Editar proposta #${editing.number}` : 'Nova proposta'}</h1>
      {stageId && <div className="info-box">📄 Ao salvar, esta proposta entra no funil como card na etapa para onde você arrastou o lead (marcada como enviada; em Ganho, como aceita).</div>}
      {editing ? (
        <div className="card stack" style={{ gap: '.35rem' }}>
          <div><b>Lead:</b> <Link to={`/app/leads/${editing.lead_id}`}>{(leads.data ?? []).find((l) => l.id === editing.lead_id)?.name ?? 'Ver lead'}</Link></div>
          {editing.status === 'sent' && <small className="muted">Esta proposta já foi enviada ao cliente. Depois de salvar, envie de novo para ele receber a versão atualizada.</small>}
          <small className="muted">Os produtos que já estavam mantêm o preço da época; produtos novos entram com o preço atual do cadastro.</small>
        </div>
      ) : (
        <LeadPicker leads={leads.data} loading={leads.loading} leadId={leadId} onChange={setLeadId} fromCard={!!params.get('leadId')} />
      )}
      <div className="card stack">
        {items.map((it, i) => (
          <div key={i} className="form-grid">
            <div className="pp-field">
              <span id={`pp-l-${i}`}>Produto</span>
              <ProductPicker products={catalog} value={it.productId} onChange={(v) => setItem(i, 'productId', v)} required labelledBy={`pp-l-${i}`} />
            </div>
            <label>Quantidade<input required inputMode="decimal" value={it.quantity} onChange={(e) => setItem(i, 'quantity', e.target.value)} />
              <Disponivel av={av} productId={it.productId} wanted={wanted.get(it.productId) ?? 0} />
            </label>
            <label>Desconto (%)<input inputMode="decimal" value={it.discountPercent} onChange={(e) => setItem(i, 'discountPercent', e.target.value)} /></label>
            <div className="row" style={{ alignSelf: 'end' }}>{items.length > 1 && <button type="button" className="secondary" onClick={() => setItems(items.filter((_, j) => j !== i))}>Remover</button>}</div>
          </div>
        ))}
        <div><button type="button" className="secondary" onClick={() => setItems([...items, { productId: '', quantity: '1', discountPercent: '0' }])}>+ Item</button></div>
      </div>
      <div className="form-grid">
        <label>Frete (R$)<input inputMode="decimal" value={freight} onChange={(e) => setFreight(e.target.value)} /></label>
        <label>Validade<input type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} /></label>
        <label>Previsão de fechamento<input type="date" value={expectedClose} onChange={(e) => setExpectedClose(e.target.value)} /></label>
        <label>Temperatura
          <select value={temperature} onChange={(e) => setTemperature(e.target.value)}>
            <option value="">Não definida</option>
            {Object.entries(TEMPERATURE).map(([k, v]) => <option key={k} value={k}>{TEMPERATURE_ICON[k]} {v}</option>)}
          </select>
        </label>
        <label>Responsável
          <select value={ownerId} disabled={!can(me.user.role, 'manager')} onChange={(e) => setOwnerId(e.target.value)}>
            {(users.data ?? [{ id: me.user.id, name: me.user.name }]).filter((u) => u.status !== 'inactive').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </label>
      </div>
      <section className="card stack" aria-labelledby="pn-cob">
        <div>
          <h2 id="pn-cob" style={{ margin: 0 }}>Pagamento</h2>
          <small className="muted">Vira as parcelas do pedido e entra em Receitas quando a nota for emitida.</small>
        </div>
        <PaymentFields value={pay} onChange={setPay} totalCents={Math.round(preview)}
          sellerName={(users.data ?? []).find((u) => u.id === ownerId)?.name ?? me.user.name} />
        <label style={{ maxWidth: 420 }}>Observação da condição (opcional, vai no PDF)
          <input value={paymentTerms} onChange={(e) => setPaymentTerms(e.target.value)} placeholder="Ex.: boleto bancário, 1ª parcela na entrega" maxLength={500} />
        </label>
      </section>
      <div className="muted">Prévia: {brl(Math.round(preview))} (o valor final é calculado pelo servidor)</div>
      {submit.error && <div className="error">{submit.error}</div>}
      <div className="row" style={{ gap: '.5rem' }}>
        <button disabled={submit.busy}>{editing ? (submit.busy ? 'Salvando…' : 'Salvar alterações') : submit.busy ? 'Gerando…' : 'Gerar proposta'}</button>
        {editing && <button type="button" className="secondary" onClick={() => nav(`/app/propostas/${editing.id}`)}>Cancelar</button>}
      </div>
    </form>
  );
}

export function ProposalView() {
  const { id } = useParams();
  const { data: p, reload, error } = useApi<any>(`/proposals/${id}`);
  const stageError = (useLocation().state as { stageError?: string } | null)?.stageError;
  const [askLost, lostDialog] = useLostReason();
  const act = useSubmit(async (action: 'send' | 'accept' | 'reject') => {
    let body: { lostReason: string } | undefined;
    if (action === 'reject') {
      const lostReason = await askLost({ title: `Proposta nº ${p?.number} recusada`, subtitle: p ? `Total ${brl(p.total_cents)}` : undefined, confirmLabel: 'Marcar como recusada' });
      if (!lostReason) return;
      body = { lostReason };
    }
    await api(`/proposals/${id}/${action}`, { method: 'POST', body });
    reload();
  });
  if (error) return <div className="error">{error.message}</div>;
  if (!p) return <div className="muted">Carregando…</div>;
  return (
    <div className="stack">
      <div className="row between">
        <h1>Proposta #{p.number} <span className={`badge ${p.status}`}>{PROPOSAL_STATUS[p.status] ?? p.status}</span></h1>
        <div className="prop-actions">
          <div className="row">
            <a href={`/api/proposals/${p.id}/pdf`} target="_blank" rel="noopener"><button className="secondary">PDF</button></a>
            {(p.status === 'draft' || p.status === 'sent') && <Link to={`/app/propostas/${p.id}/editar`}><button className="secondary">✎ Editar</button></Link>}
            {p.status === 'draft' && <button disabled={act.busy} onClick={() => act.run('send')}>Marcar como enviada</button>}
            {p.status === 'sent' && <><button disabled={act.busy} onClick={() => act.run('accept')}>Aceita</button><button className="danger" disabled={act.busy} onClick={() => act.run('reject')}>Recusada</button></>}
          </div>
          {(p.status === 'draft' || p.status === 'sent') && <SendButtons proposal={p} onSent={reload} />}
        </div>
      </div>
      {lostDialog}
      {act.error && <div className="error">{act.error}</div>}
      {p.status === 'rejected' && p.lost_reason && <div className="lost-reason-box"><b>Motivo da perda:</b> {p.lost_reason}</div>}
      {stageError && <div className="error" role="alert">A proposta foi criada, mas não entrou no funil: {stageError}</div>}
      <div><Link to={`/app/leads/${p.lead_id}`}>Ver lead</Link></div>
      <ProposalMeta proposal={p} onSaved={reload} />
      <ProposalItems p={p} />
      <div className="prop-bottom">
        <ProposalPayment p={p} onSaved={reload} />
        <div className="stack" style={{ gap: '.75rem' }}>
          <div className="card prop-totals">
            <div className="row between"><span>Subtotal</span><span>{brl(p.subtotal_cents)}</span></div>
            <div className="row between"><span>Descontos</span><span>-{brl(p.discount_cents)}</span></div>
            <TaxLines p={p} />
            <div className="row between"><span>Frete</span><span>{brl(p.freight_cents)}</span></div>
            <div className="row between prop-total"><span>Total</span><span>{brl(p.total_cents)}</span></div>
          </div>
          {p.order && <ProposalOrder p={p} />}
        </div>
      </div>
    </div>
  );
}

/** Cobrança da proposta: vira as parcelas do pedido. Editável até a nota ser registrada. */
function ProposalPayment({ p, onSaved }: { p: any; onSaved: () => void }) {
  const pay: PaymentView | null = p.payment;
  const [edit, setEdit] = useState<PaymentDraft | null>(null);
  const locked = p.order?.nf_status === 'issued' || p.status === 'rejected';
  const save = useSubmit(async () => {
    if (!edit) return;
    const problem = draftProblem(edit, Number(p.total_cents));
    if (problem) throw new Error(problem);
    await api(`/proposals/${p.id}`, { method: 'PATCH', body: { payment: draftBody(edit) ?? undefined } });
    setEdit(null);
    onSaved();
  });
  return (
    <section className="card stack prop-pay" aria-labelledby="pp-title">
      <div className="row between wrap">
        <h2 id="pp-title" style={{ margin: 0 }}>Pagamento</h2>
        {!edit && !locked && <button type="button" className="secondary sm" onClick={() => setEdit(draftFrom(pay))}>{pay?.mode ? 'Editar' : 'Definir pagamento'}</button>}
      </div>
      {edit ? (
        <>
          <PaymentFields value={edit} onChange={setEdit} totalCents={Number(p.total_cents)} sellerName={p.owner_name} />
          {save.error && <div className="error" role="alert">{save.error}</div>}
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="button" disabled={save.busy || !edit.mode} onClick={() => save.run()}>{save.busy ? 'Salvando…' : 'Salvar pagamento'}</button>
            <button type="button" className="secondary" onClick={() => setEdit(null)}>Cancelar</button>
          </div>
        </>
      ) : pay?.mode ? (
        <>
          <dl className="prop-pay-dl">
            <div><dt>Pagamento</dt><dd>{pay.mode === 'cash' ? 'À vista' : `A prazo · ${pay.occurrence}`}</dd></div>
            <div><dt>Forma</dt><dd>{pay.method?.name ?? '—'}</dd></div>
            <div><dt>Conta</dt><dd>{pay.account?.name ?? '—'}</dd></div>
            <div><dt>Centro</dt><dd>{pay.center?.name ?? '—'}</dd></div>
            <div><dt>Categoria</dt><dd>{pay.category?.name ?? '—'}</dd></div>
            <div><dt>Lançamento</dt><dd>{dayBR(pay.base_date)}</dd></div>
          </dl>
          <div className="table-wrap">
            <table className="cob-table">
              <thead><tr><th>Vencimento</th><th>Parcela</th><th className="num">Valor</th></tr></thead>
              <tbody>{pay.installments.map((i) => <tr key={i.number}><td>{dayBR(i.due_date)}</td><td>{i.number}/{i.installments}</td><td className="num">{brl(i.amount_cents)}</td></tr>)}</tbody>
            </table>
          </div>
          {locked && p.order?.nf_status === 'issued' && <small className="muted">Nota registrada: as parcelas já estão em Receitas.</small>}
        </>
      ) : (
        <p className="muted" style={{ margin: 0 }}>{p.payment_terms ? `Condição: ${p.payment_terms}. ` : ''}Pagamento ainda não definido.</p>
      )}
    </section>
  );
}

/** Proposta aceita: o pedido, a fase e a nota. */
function ProposalOrder({ p }: { p: any }) {
  const o = p.order;
  return (
    <section className="card stack prop-order" aria-labelledby="po-title">
      <h2 id="po-title" style={{ margin: 0 }}>🧾 Pedido nº {p.number}</h2>
      <dl className="prop-pay-dl">
        <div><dt>Fase</dt><dd>{o.stage_name ?? '—'}</dd></div>
        <div><dt>Nota</dt><dd>{o.nf_status === 'issued' ? <span className="badge accepted">NF-e nº {o.nf_number} · série {o.nf_series}</span> : <span className="badge draft">Pendente</span>}</dd></div>
        {o.tracking && <div><dt>Rastreio</dt><dd>{o.tracking}</dd></div>}
      </dl>
      <Link to={`/app/gestao/vendas/pedidos?pedido=${o.id}`}><button type="button" className="secondary">Abrir pedido →</button></Link>
    </section>
  );
}

/**
 * Enviar ao cliente: WhatsApp (abre o WhatsApp do vendedor com a mensagem e o link da
 * proposta) e e-mail (sai pela conta de e-mail da empresa, com o PDF anexo).
 * Os dois marcam a proposta como enviada.
 */
function SendButtons({ proposal, onSent }: { proposal: any; onSent: () => void }) {
  const [mailOpen, setMailOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const navigate = useNavigate();
  // WhatsApp: sempre pelo Atendimento (conversa do lead, com a mensagem e o link prontos)
  const waChat = useSubmit(async () => {
    const r = await api<{ conversationId: string; text: string; windowOpen: boolean; url: string }>(`/proposals/${proposal.id}/share/whatsapp-chat`, { method: 'POST' });
    onSent();
    navigate(`/app/atendimento/whatsapp?c=${r.conversationId}`, { state: { draft: r.text, draftUrl: r.url } });
  });
  return (
    <div className="send-buttons">
      <button type="button" className="btn-wa" disabled={waChat.busy} onClick={() => waChat.run()}>
        <span aria-hidden>💬</span> {waChat.busy ? 'Abrindo…' : 'Enviar pelo WhatsApp'}
      </button>
      <button type="button" className="btn-mail" onClick={() => setMailOpen(true)}>
        <span aria-hidden>✉</span> Enviar por e-mail
      </button>
      {(waChat.error || notice) && <div className={waChat.error ? 'error' : 'muted'} role="status">{waChat.error ?? notice}</div>}
      {mailOpen && <EmailDialog proposal={proposal} onClose={() => setMailOpen(false)} onSent={(msg) => { setMailOpen(false); setNotice(msg); onSent(); }} />}
    </div>
  );
}

function EmailDialog({ proposal, onClose, onSent }: { proposal: any; onClose: () => void; onSent: (msg: string) => void }) {
  const lead = useApi<{ email: string | null; name: string }>(`/leads/${proposal.lead_id}`);
  const [to, setTo] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [noChannel, setNoChannel] = useState(false);
  const idem = useIdempotencyKey();
  const toValue = to ?? lead.data?.email ?? '';

  const send = useSubmit(async () => {
    try {
      const r = await api<{ to: string }>(`/proposals/${proposal.id}/share/email`, {
        method: 'POST', body: { to: toValue || undefined, message: message.trim() || undefined }, idempotencyKey: idem.key(),
      });
      idem.renew();
      onSent(`Proposta enviada por e-mail para ${r.to}, com o PDF anexo.`);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'channel_not_configured') { setNoChannel(true); return; }
      throw e;
    }
  });
  // Sem e-mail da empresa conectado: abre o e-mail do próprio vendedor com tudo preenchido
  const openMailApp = useSubmit(async () => {
    const r = await api<{ to: string; subject: string; text: string }>(`/proposals/${proposal.id}/share/link`, { method: 'POST' });
    const body = (message.trim() ? `${message.trim()}\n\n` : '') + r.text;
    location.href = `mailto:${encodeURIComponent(toValue || r.to)}?subject=${encodeURIComponent(r.subject)}&body=${encodeURIComponent(body)}`;
    onSent('Seu programa de e-mail foi aberto com a mensagem e o link da proposta.');
  });

  return (
    <div className="modal-bg" role="dialog" aria-modal="true" aria-labelledby="mail-title" onClick={onClose}>
      <form className="card modal stack" onClick={(e) => e.stopPropagation()} onSubmit={(e: FormEvent) => { e.preventDefault(); send.run(); }}>
        <h2 id="mail-title" style={{ marginTop: 0 }}>Enviar proposta #{proposal.number} por e-mail</h2>
        <label>Para
          <input type="email" required value={toValue} onChange={(e) => setTo(e.target.value)} placeholder="cliente@empresa.com.br" />
        </label>
        <label>Mensagem (opcional)
          <textarea rows={4} value={message} maxLength={2000} onChange={(e) => setMessage(e.target.value)} placeholder="Ex.: Conforme conversamos, segue nossa proposta." />
        </label>
        <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>
          Vai com o PDF anexo e um link para o cliente ver a proposta online (válido por 30 dias).
        </p>
        {noChannel ? (
          <div className="banner" style={{ margin: 0 }}>
            O e-mail da empresa ainda não está conectado (Marketing → Canais). Você pode enviar pelo seu próprio programa de e-mail.
          </div>
        ) : send.error && <div className="error">{send.error}</div>}
        {openMailApp.error && <div className="error">{openMailApp.error}</div>}
        <div className="row">
          {noChannel
            ? <button type="button" disabled={openMailApp.busy} onClick={() => openMailApp.run()}>Abrir no meu e-mail</button>
            : <button disabled={send.busy || lead.loading}>{send.busy ? 'Enviando…' : 'Enviar'}</button>}
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
        </div>
      </form>
    </div>
  );
}

/** Responsável, temperatura e previsão de fechamento (editáveis; não mexem em valores). */
function ProposalMeta({ proposal: p, onSaved }: { proposal: any; onSaved: () => void }) {
  const { me } = useSession();
  const users = useApi<any[]>('/users');
  const save = useSubmit(async (body: Record<string, unknown>) => {
    await api(`/proposals/${p.id}`, { method: 'PATCH', body });
    onSaved();
  });
  const open = p.status === 'draft' || p.status === 'sent';
  return (
    <div className="card form-grid prop-meta">
      <label>Responsável
        <select value={p.owner_id ?? ''} disabled={save.busy || !can(me.user.role, 'manager')} onChange={(e) => save.run({ ownerId: e.target.value })}>
          {!p.owner_id && <option value="">—</option>}
          {(users.data ?? (p.owner_id ? [{ id: p.owner_id, name: p.owner_name }] : [])).filter((u: any) => u.status !== 'inactive' || u.id === p.owner_id).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
      </label>
      <fieldset>
        <legend>Temperatura</legend>
        <div className="temp-pick" role="radiogroup" aria-label="Temperatura">
          {Object.entries(TEMPERATURE).map(([k, v]) => (
            <button key={k} type="button" role="radio" aria-checked={p.temperature === k} disabled={save.busy || !open}
              className={`temp temp-${k} ${p.temperature === k ? 'on' : ''}`}
              onClick={() => save.run({ temperature: p.temperature === k ? null : k })}>
              <span aria-hidden>{TEMPERATURE_ICON[k]}</span> {v}
            </button>
          ))}
        </div>
      </fieldset>
      <label>Previsão de fechamento
        <input type="date" value={p.expected_close_date?.slice(0, 10) ?? ''} disabled={save.busy || !open}
          onChange={(e) => save.run({ expectedCloseDate: e.target.value || null })} />
      </label>
      {save.error && <div className="error" style={{ gridColumn: '1 / -1' }}>{save.error}</div>}
    </div>
  );
}

const LEAD_STATUS: Record<string, string> = { open: 'Em aberto', won: 'Ganho', lost: 'Perdido' };

/**
 * Cliente da proposta = um lead do funil. Vindo do card ("Nova proposta" na página do
 * lead), já chega escolhido; dá para trocar. Sem leads, aponta para o Funil.
 */
function LeadPicker({ leads, loading, leadId, onChange, fromCard }: {
  leads: any[] | null; loading: boolean; leadId: string; onChange: (id: string) => void; fromCard: boolean;
}) {
  const [changing, setChanging] = useState(!fromCard);
  const [q, setQ] = useState('');
  const inList = leads?.find((l) => l.id === leadId);
  // Lead do card fora da lista (ela traz os 1000 mais recentes): busca ele direto
  const single = useApi<any>(leadId && leads && !inList ? `/leads/${leadId}` : null);
  const current = inList ?? (single.data?.id === leadId ? single.data : undefined);
  if (loading && !leads) return <p className="muted">Carregando leads…</p>;
  if (leads && !leads.length) {
    return (
      <div className="banner" style={{ margin: 0 }}>
        Nenhum lead cadastrado ainda. A proposta é feita para um lead do funil: cadastre em{' '}
        <Link to="/app/funil">Funil (Kanban) → + Novo lead</Link> e volte aqui.
      </div>
    );
  }
  if (!changing && current) {
    return (
      <div className="card lead-chosen">
        <div>
          <div className="muted lbl-sm">Cliente (lead do funil)</div>
          <b>{current.name}</b>{current.company ? ` — ${current.company}` : ''}
          {current.cnpj && <span className="muted"> · CNPJ {formatCnpj(current.cnpj)}</span>}
          {' '}<span className={`badge ${current.status}`}>{LEAD_STATUS[current.status] ?? current.status}</span>
          {current.status !== 'open' && (
            <div className="muted" style={{ fontSize: '.82rem', marginTop: '.25rem' }}>
              Este lead já está {LEAD_STATUS[current.status]?.toLowerCase()}. Você pode fazer a proposta mesmo assim (ex.: venda nova para o mesmo cliente).
            </div>
          )}
        </div>
        <button type="button" className="secondary sm" onClick={() => setChanging(true)}>Trocar lead</button>
      </div>
    );
  }
  const needle = q.trim().toLowerCase();
  const digits = q.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  const match = (l: any) => !needle || `${l.name} ${l.company ?? ''}`.toLowerCase().includes(needle) || (digits.length >= 3 && !!l.cnpj?.includes(digits));
  const groups = (['open', 'won', 'lost'] as const)
    .map((st) => ({ st, items: (leads ?? []).filter((l) => l.status === st && (match(l) || l.id === leadId)) }))
    .filter((g) => g.items.length);
  return (
    <div className="lead-pick">
      <label>Cliente (lead do funil)
        <input type="search" placeholder="Buscar por nome, empresa ou CNPJ" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <select required aria-label="Lead" value={leadId} onChange={(e) => { onChange(e.target.value); if (e.target.value) setChanging(false); }}>
        <option value="">Selecione o lead…</option>
        {groups.map((g) => (
          <optgroup key={g.st} label={LEAD_STATUS[g.st]}>
            {g.items.map((l) => <option key={l.id} value={l.id}>{l.name}{l.company ? ` — ${l.company}` : ''}{l.cnpj ? ` · ${formatCnpj(l.cnpj)}` : ''}</option>)}
          </optgroup>
        ))}
      </select>
      <small className="muted">Não achou? Cadastre em <Link to="/app/funil">Funil (Kanban) → + Novo lead</Link>.</small>
    </div>
  );
}

type TaxLine = { key: string; label: string; cents: number; rates: number[] };
const pctBp = (bp: number) => `${(bp / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;

/** Impostos da proposta: os que somam no total; e, à parte, os inclusos no preço e os informativos (2026). */
function TaxLines({ p }: { p: any }) {
  const t: { added: TaxLine[]; included: TaxLine[]; informative: TaxLine[] } | undefined = p.taxes;
  const sumAdded = (t?.added ?? []).reduce((a, l) => a + l.cents, 0);
  const rates = (l: TaxLine) => l.rates.map(pctBp).join('/');
  return (
    <>
      {t && t.added.length && sumAdded === Number(p.tax_cents)
        ? t.added.map((l) => <div key={l.key} className="row between"><span>{l.label} <small className="muted">{rates(l)}</small></span><span>{brl(l.cents)}</span></div>)
        : Number(p.tax_cents) > 0 && <div className="row between"><span>Tributos (estim.)</span><span>{brl(p.tax_cents)}</span></div>}
      {t && (t.included.length > 0 || t.informative.length > 0) && (
        <div className="tax-lines muted small">
          {t.included.map((l) => <div key={l.key} className="row between"><span>{l.label} {rates(l)} (incluso no preço)</span><span>{brl(l.cents)}</span></div>)}
          {t.informative.map((l) => <div key={l.key} className="row between"><span>{l.label} {rates(l)} (2026, informativo)</span><span>{brl(l.cents)}</span></div>)}
        </div>
      )}
    </>
  );
}
