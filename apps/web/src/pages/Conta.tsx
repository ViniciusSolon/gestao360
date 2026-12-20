import { useState } from 'react';
import { useApi } from '../lib/api';

type Tier = 'starter' | 'essential' | 'pro' | 'business';
interface Limits { users: number | null; leads?: number | null; pipelines?: number | null; waNumbers?: number | null; automations?: number | null; invoicesPerMonth?: number | null }
interface Plan { product: 'crm' | 'gestao'; tier: Tier; name: string; tagline: string; priceCents: number; dbCode?: string; popular?: boolean; limits: Limits; features: string[] }
interface Product { code: 'crm' | 'gestao'; name: string; description: string; available: boolean }
interface Account {
  tenant: { status: string; trialEndsAt: string; subscription: { status: string; current_period_end: string | null } | null };
  subscriptions: { product: 'crm' | 'gestao'; tier: Tier | null; planName: string; priceCents: number }[];
  totals: { grossCents: number; discountCents: number; totalCents: number };
  usage: { users: number; leads: number; pipelines: number; waNumbers: number; automations: number };
  catalog: { products: Product[]; plans: Plan[]; comboDiscountPct: number };
}

const brl = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const lim = (n: number | null | undefined) => (n === null ? 'ilimitado' : n === undefined ? null : n.toLocaleString('pt-BR'));
const STATUS: Record<string, string> = { trialing: 'Em teste', active: 'Ativa', past_due: 'Pagamento pendente', suspended: 'Suspensa', canceled: 'Cancelada' };

const LIMIT_LABEL: [keyof Limits, string][] = [
  ['users', 'usuários'], ['leads', 'leads'], ['pipelines', 'funis'], ['waNumbers', 'números de WhatsApp'],
  ['automations', 'automações'], ['invoicesPerMonth', 'notas fiscais por mês'],
];

/** "Minha conta": produtos contratados, uso, resumo da assinatura e os planos disponíveis. */
export function Conta() {
  const { data, error } = useApi<Account>('/billing/account');
  const [product, setProduct] = useState<'crm' | 'gestao'>('crm');
  if (error) return <p className="error">{error.message}</p>;
  if (!data) return <p className="muted">Carregando…</p>;
  const crm = data.subscriptions.find((s) => s.product === 'crm');
  const crmPlan = data.catalog.plans.find((p) => p.product === 'crm' && p.tier === crm?.tier);
  const prod = data.catalog.products.find((p) => p.code === product)!;
  const meter = (label: string, used: number, max: number | null | undefined) => max === undefined ? null : (
    <div className="conta-meter">
      <div className="row between"><span>{label}</span><span>{used.toLocaleString('pt-BR')} / {max === null ? '∞' : max.toLocaleString('pt-BR')}</span></div>
      <div className="conta-bar" role="progressbar" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={max ?? undefined}>
        <span style={{ width: `${max === null ? 4 : Math.min(100, (used / Math.max(1, max)) * 100)}%` }} />
      </div>
    </div>
  );

  return (
    <section className="conta">
      <h1 style={{ marginBottom: '.2rem' }}>👑 Minha conta</h1>
      <p className="muted" style={{ marginTop: 0 }}>Suas soluções, planos e assinatura.</p>
      <div className="conta-top">
        <div className="stack">
          <h2 style={{ margin: 0 }}>Soluções e planos</h2>
          <div className="conta-products">
            <article className="card conta-product" aria-label="Lever Vendas">
              <div className="row between"><strong>Lever Vendas</strong><span className="badge active">{STATUS[data.tenant.status] ?? data.tenant.status}</span></div>
              <small className="muted">Plano {crm?.planName} · {brl(crm?.priceCents ?? 0)}/mês</small>
              {meter('Usuários', data.usage.users, crmPlan?.limits.users)}
              {meter('Leads', data.usage.leads, crmPlan?.limits.leads)}
              {meter('Números de WhatsApp', data.usage.waNumbers, crmPlan?.limits.waNumbers)}
              {meter('Funis', data.usage.pipelines, crmPlan?.limits.pipelines)}
              {meter('Automações', data.usage.automations, crmPlan?.limits.automations)}
            </article>
            <article className="card conta-product off" aria-label="Lever Gestão">
              <div className="row between"><strong>Lever Gestão</strong><span className="badge draft">Em breve</span></div>
              <small className="muted">ERP integrado ao Lever Vendas: notas fiscais, compras, financeiro, estoque e fiscal.</small>
              <small className="muted">Contratando os dois, {data.catalog.comboDiscountPct}% de desconto no total.</small>
            </article>
          </div>
        </div>
        <aside className="card conta-summary" aria-label="Resumo da assinatura">
          <strong>💳 Resumo da assinatura</strong>
          {data.subscriptions.map((s) => (
            <div key={s.product} className="row between"><span>{s.product === 'crm' ? 'Lever Vendas' : 'Lever Gestão'} · {s.planName}</span><span>{brl(s.priceCents)}</span></div>
          ))}
          {data.totals.discountCents > 0 && <div className="row between conta-disc"><span>Desconto combo {data.catalog.comboDiscountPct}%</span><span>− {brl(data.totals.discountCents)}</span></div>}
          <div className="row between conta-total"><span>Total mensal</span><strong>{brl(data.totals.totalCents)}</strong></div>
          {data.tenant.status === 'trialing' && <small className="muted">Teste grátis até {new Date(data.tenant.trialEndsAt).toLocaleDateString('pt-BR')}.</small>}
          <small className="muted">Para mudar de plano ou contratar o Lever Gestão, fale com a nossa equipe.</small>
        </aside>
      </div>

      <div className="row between wrap" style={{ gap: '.5rem', marginTop: '1.5rem' }}>
        <h2 style={{ margin: 0 }}>Planos</h2>
        <div className="seg" role="tablist" aria-label="Produto">
          {data.catalog.products.map((p) => (
            <button key={p.code} type="button" role="tab" aria-selected={product === p.code} className={product === p.code ? 'on' : ''} onClick={() => setProduct(p.code)}>
              {p.name}{!p.available && ' (em breve)'}
            </button>
          ))}
        </div>
      </div>
      <p className="muted">{prod.description}</p>
      <div className="conta-plans">
        {data.catalog.plans.filter((p) => p.product === product).map((p, i, all) => {
          const current = product === 'crm' && crm?.tier === p.tier;
          return (
            <article key={p.tier} className={`card conta-plan${p.popular ? ' popular' : ''}${current ? ' current' : ''}`} aria-label={`Plano ${p.name}`}>
              <div className="row between">
                <strong className="conta-plan-name">{p.name}</strong>
                {current ? <span className="badge active">Seu plano</span> : p.popular && <span className="badge">★ Popular</span>}
              </div>
              <small className="muted">{p.tagline}</small>
              <div className="conta-price">{brl(p.priceCents)}<small>/mês</small></div>
              <ul className="conta-limits">
                {LIMIT_LABEL.map(([k, label]) => {
                  const v = lim(p.limits[k]);
                  return v && <li key={k}><strong>{v}</strong> {label}</li>;
                })}
              </ul>
              <small className="muted">{i === 0 ? 'Inclui:' : `Tudo do ${all[i - 1].name}, mais:`}</small>
              <ul className="conta-features">{p.features.map((f) => <li key={f}>{f}</li>)}</ul>
            </article>
          );
        })}
      </div>
    </section>
  );
}
