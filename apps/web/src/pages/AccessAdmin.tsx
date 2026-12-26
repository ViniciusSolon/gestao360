import { useEffect, useMemo, useState } from 'react';
import { api, useApi, useSubmit } from '../lib/api';
import { GROUPS, ITEMS } from '../lib/access';
import { useSession } from '../lib/session';
import { IndicadoresDialog, useStockCfg } from '../gestao/telas/indicadores';

/**
 * Organização › Gestão de acesso: para cada cargo, quais telas aparecem no menu da esquerda
 * e em que ordem. O proprietário sempre vê tudo. Telas sensíveis (Usuários, Canais, Gestão de
 * metas, Gestão de acesso) não descem de cargo; o servidor confere tudo de novo ao salvar.
 */
type ConfigRole = 'seller' | 'manager' | 'admin';
const ROLE_NAME: Record<ConfigRole, string> = { seller: 'Vendedor', manager: 'Gerente', admin: 'Administrador' };
interface RoleAccess {
  items: Record<string, boolean>; order: string[]; defaults: Record<string, boolean>;
  rules: Record<string, { canShow: boolean; canHide: boolean }>;
}
interface AccessResp { defaultOrder: string[]; roles: Record<ConfigRole, RoleAccess> }

const move = <T,>(list: T[], i: number, d: -1 | 1) => {
  const j = i + d;
  if (j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
};

export function AccessAdmin() {
  const { reload: reloadSession } = useSession();
  const { data, error, reload } = useApi<AccessResp>('/access');
  const [role, setRole] = useState<ConfigRole>('seller');
  const [items, setItems] = useState<Record<string, boolean>>({});
  const [groups, setGroups] = useState<string[]>([]);
  const [subs, setSubs] = useState<Record<string, string[]>>({});
  const [saved, setSaved] = useState(false);

  // Carrega o cargo escolhido no rascunho da tela
  useEffect(() => {
    const r = data?.roles[role];
    if (!r) return;
    const pos = (k: string) => { const i = r.order.indexOf(k); return i < 0 ? 999 : i; };
    setItems({ ...r.items });
    setGroups(Object.keys(GROUPS).sort((a, b) => pos(a) - pos(b)));
    setSubs(Object.fromEntries(Object.keys(GROUPS).map((g) => [g, Object.keys(ITEMS).filter((k) => ITEMS[k].group === g).sort((a, b) => pos(a) - pos(b))])));
  }, [data, role]);
  useEffect(() => { setSaved(false); }, [role]);

  const r = data?.roles[role];
  const order = useMemo(() => [...groups, ...groups.flatMap((g) => (subs[g] ?? []).filter((k) => k !== g))], [groups, subs]);
  const snapshot = JSON.stringify({ items, order });
  const [loaded, setLoaded] = useState('');
  useEffect(() => { if (r && groups.length && !loaded) setLoaded(snapshot); }, [r, groups.length, loaded, snapshot]);
  useEffect(() => { setLoaded(''); }, [data, role]);
  const dirty = !!loaded && loaded !== snapshot;

  const save = useSubmit(async () => {
    await api(`/access/${role}`, { method: 'PUT', body: { items, order } });
    await reload();
    reloadSession();
    setSaved(true);
  });

  const restore = () => {
    if (!r || !data) return;
    setItems({ ...r.defaults });
    const pos = (k: string) => data.defaultOrder.indexOf(k);
    setGroups(Object.keys(GROUPS).sort((a, b) => pos(a) - pos(b)));
    setSubs(Object.fromEntries(Object.keys(GROUPS).map((g) => [g, Object.keys(ITEMS).filter((k) => ITEMS[k].group === g).sort((a, b) => pos(a) - pos(b))])));
    setSaved(false);
  };

  return (
    <div className="cp">
      <h1>Gestão de acesso</h1>
      <p className="muted">
        Escolha, para cada cargo, quais telas aparecem no menu da esquerda e em que ordem. Tela escondida também fica
        bloqueada pelo endereço. O proprietário sempre vê tudo.
      </p>
      {error && <p className="error">{error.message}</p>}
      <div className="seg" role="tablist" aria-label="Cargo">
        {(Object.keys(ROLE_NAME) as ConfigRole[]).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={role === k} className={role === k ? 'on' : ''} onClick={() => setRole(k)}>{ROLE_NAME[k]}</button>
        ))}
      </div>
      {r && (
        <section className="card stack acc-list" aria-label={`Menu do ${ROLE_NAME[role]}`} style={{ marginTop: '1rem' }}>
          <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
            Use as setas para mudar a ordem. <span className="badge sent">liberado</span> = tela que normalmente é de cargo acima e você liberou.
            Liberar não muda o que a pessoa enxerga dentro da tela: o vendedor continua vendo só os próprios leads e clientes,
            e as ações de gestão (importar, transferir, investimento, descadastros) seguem com o gerente.
          </p>
          <ol className="acc-groups">
            {groups.map((g, gi) => {
              const keys = subs[g] ?? [];
              const anyOn = keys.some((k) => items[k]);
              const leaf = keys.length === 1 && keys[0] === g;
              return (
                <li key={g} className={`acc-group ${anyOn ? '' : 'off'}`}>
                  <div className="acc-row">
                    {leaf ? (
                      <label className="acc-check">
                        <input type="checkbox" checked={!!items[g]} disabled={(items[g] && !r.rules[g].canHide) || (!items[g] && !r.rules[g].canShow)} onChange={(e) => setItems({ ...items, [g]: e.target.checked })} />
                        <strong>{GROUPS[g].label}</strong>
                      </label>
                    ) : <strong>{GROUPS[g].label}</strong>}
                    {!anyOn && <small className="muted">não aparece no menu</small>}
                    <span className="acc-arrows">
                      <button type="button" className="secondary sm" aria-label={`Subir ${GROUPS[g].label}`} disabled={gi === 0} onClick={() => setGroups(move(groups, gi, -1))}>↑</button>
                      <button type="button" className="secondary sm" aria-label={`Descer ${GROUPS[g].label}`} disabled={gi === groups.length - 1} onClick={() => setGroups(move(groups, gi, 1))}>↓</button>
                    </span>
                  </div>
                  {!leaf && <ul className="acc-items">
                    {keys.map((k, ki) => {
                      const rule = r.rules[k];
                      const on = !!items[k];
                      const disabled = (on && !rule.canHide) || (!on && !rule.canShow);
                      const granted = on && !r.defaults[k];
                      return (
                        <li key={k} className="acc-row">
                          <label className="acc-check">
                            <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => setItems({ ...items, [k]: e.target.checked })} />
                            <span>{ITEMS[k].label}</span>
                          </label>
                          {granted && <span className="badge sent">liberado</span>}
                          {!on && !rule.canShow && <small className="muted">só {k === 'organizacao.usuarios' || k === 'organizacao.acesso' ? 'administrador' : 'gerente ou acima'}</small>}
                          {on && !rule.canHide && <small className="muted">sempre visível</small>}
                          {keys.length > 1 && (
                            <span className="acc-arrows">
                              <button type="button" className="secondary sm" aria-label={`Subir ${ITEMS[k].label}`} disabled={ki === 0} onClick={() => setSubs({ ...subs, [g]: move(keys, ki, -1) })}>↑</button>
                              <button type="button" className="secondary sm" aria-label={`Descer ${ITEMS[k].label}`} disabled={ki === keys.length - 1} onClick={() => setSubs({ ...subs, [g]: move(keys, ki, 1) })}>↓</button>
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>}
                </li>
              );
            })}
          </ol>
          {save.error && <p className="error" role="alert">{save.error}</p>}
          {saved && !dirty && <p className="muted" role="status" style={{ margin: 0 }}>Salvo. Vale no próximo carregamento de página de quem tem esse cargo.</p>}
          <div className="row end" style={{ gap: '.5rem' }}>
            <button type="button" className="secondary" onClick={restore}>Voltar ao padrão</button>
            <button type="button" disabled={save.busy} onClick={() => save.run()}>{save.busy ? 'Salvando…' : `Salvar menu do ${ROLE_NAME[role]}`}</button>
          </div>
        </section>
      )}
      <CreditApprovers />
      <StockAccess />
      <WaNumbersAccess />
    </div>
  );
}

/**
 * Quais números de WhatsApp da empresa cada vendedor pode usar no Atendimento.
 * Padrão: todos os vendedores usam todos. O número próprio de um vendedor é sempre dele.
 */
interface WaNumberAccess { id: string; name: string; provider: string; is_default: boolean; connected: boolean; restricted: boolean; seller_ids: string[] }
interface WaAccessResp { numbers: WaNumberAccess[]; sellers: { id: string; name: string }[] }

function WaNumbersAccess() {
  const { data, error, reload } = useApi<WaAccessResp>('/access/wa-numbers');
  const [draft, setDraft] = useState<Record<string, { restricted: boolean; sellerIds: string[] }>>({});
  const [savedId, setSavedId] = useState<string | null>(null);
  useEffect(() => {
    if (data) setDraft(Object.fromEntries(data.numbers.map((n) => [n.id, { restricted: n.restricted, sellerIds: [...n.seller_ids] }])));
  }, [data]);
  const save = useSubmit(async (id: string) => {
    await api(`/access/wa-numbers/${id}`, { method: 'PUT', body: draft[id] });
    await reload();
    setSavedId(id);
  });
  const set = (id: string, v: { restricted: boolean; sellerIds: string[] }) => { setDraft({ ...draft, [id]: v }); setSavedId(null); };

  return (
    <section className="card stack" aria-label="Números de WhatsApp dos vendedores" style={{ marginTop: '1.5rem' }}>
      <h2 style={{ margin: 0 }}>📱 Números de WhatsApp dos vendedores</h2>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
        Escolha quais números da empresa cada vendedor pode usar para conversar no Atendimento. Quem não tem acesso
        não vê o número nem consegue abrir conversa por ele. O número próprio de um vendedor é sempre dele.
        Gerentes e administradores usam todos.
      </p>
      {error && <p className="error">{error.message}</p>}
      {data && data.numbers.length === 0 && <p className="muted" style={{ margin: 0 }}>Nenhum número da empresa conectado ainda. Conecte em Canais de atendimento.</p>}
      {data && data.numbers.length > 0 && data.sellers.length === 0 && <p className="muted" style={{ margin: 0 }}>Não há vendedores ativos. Convide em Usuários.</p>}
      {data?.numbers.map((n) => {
        const d = draft[n.id];
        if (!d) return null;
        const orig = JSON.stringify({ restricted: n.restricted, sellerIds: [...n.seller_ids].sort() });
        const dirty = orig !== JSON.stringify({ restricted: d.restricted, sellerIds: [...d.sellerIds].sort() });
        return (
          <fieldset key={n.id} className="stack" style={{ border: '1px solid var(--border, #ddd)', borderRadius: 8, padding: '.75rem', margin: 0 }}>
            <legend style={{ padding: '0 .35rem' }}>
              <strong>{n.name}</strong>{' '}
              <small className="muted">{n.provider === 'evolution' ? 'QR Code' : 'API oficial'}{n.is_default ? ' · principal' : ''}{n.connected ? '' : ' · desconectado'}</small>
            </legend>
            <div className="row" style={{ gap: '1rem', flexWrap: 'wrap' }}>
              <label className="acc-check"><input type="radio" name={`wa-${n.id}`} checked={!d.restricted} onChange={() => set(n.id, { ...d, restricted: false })} /> Todos os vendedores</label>
              <label className="acc-check"><input type="radio" name={`wa-${n.id}`} checked={d.restricted} onChange={() => set(n.id, { ...d, restricted: true })} /> Só os vendedores escolhidos</label>
            </div>
            {d.restricted && (
              <div className="row" style={{ gap: '.25rem 1rem', flexWrap: 'wrap' }}>
                {data.sellers.map((v) => (
                  <label key={v.id} className="acc-check">
                    <input type="checkbox" checked={d.sellerIds.includes(v.id)}
                      onChange={(e) => set(n.id, { ...d, sellerIds: e.target.checked ? [...d.sellerIds, v.id] : d.sellerIds.filter((x) => x !== v.id) })} />
                    <span>{v.name}</span>
                  </label>
                ))}
                {d.sellerIds.length === 0 && <small className="muted">Nenhum vendedor marcado: só gerentes e administradores vão usar este número.</small>}
              </div>
            )}
            <div className="row end" style={{ gap: '.5rem', alignItems: 'center' }}>
              {savedId === n.id && !dirty && <small className="muted" role="status">Salvo.</small>}
              <button type="button" className="sm" disabled={!dirty || save.busy} onClick={() => save.run(n.id)}>Salvar</button>
            </div>
          </fieldset>
        );
      })}
      {save.error && <p className="error" role="alert">{save.error}</p>}
    </section>
  );
}

/**
 * Quem pode liberar crédito para clientes (Lever Gestão › Cadastros › Clientes), por perfil (cargo).
 * Ex.: "Financeiro", "Gerente do Financeiro" — os perfis são criados em Usuários › Perfis de acesso.
 * O proprietário sempre pode.
 */
interface CreditProfile { id: string; name: string; role: 'seller' | 'manager' | 'admin'; allowed: boolean; users: number }
const LEVEL: Record<CreditProfile['role'], string> = { seller: 'Vendedor', manager: 'Gerente', admin: 'Administrador' };

function CreditApprovers() {
  const { data, error, reload } = useApi<CreditProfile[]>('/access/credit-approvers');
  const [sel, setSel] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (data) setSel(data.filter((p) => p.allowed).map((p) => p.id)); }, [data]);
  const orig = JSON.stringify((data ?? []).filter((p) => p.allowed).map((p) => p.id).sort());
  const dirty = !!data && orig !== JSON.stringify([...sel].sort());
  const save = useSubmit(async () => {
    await api('/access/credit-approvers', { method: 'PUT', body: { profileIds: sel } });
    await reload();
    setSaved(true);
  });
  return (
    <section className="card stack" aria-label="Financeiro: quem libera crédito e dá baixa" style={{ marginTop: '1.5rem' }}>
      <h2 style={{ margin: 0 }}>💳 Financeiro: quem libera crédito e dá baixa</h2>
      <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>
        Marque os cargos (perfis) que podem definir o limite de crédito dos clientes em Lever Gestão › Cadastros › Clientes
        e lançar, dar baixa ou cancelar títulos em Financeiro › Receitas e Despesas. O pedido só passa da primeira fase depois que o crédito for definido. Proprietário e administrador sempre podem.
        Crie cargos como “Financeiro” e “Gerente do Financeiro” em Usuários › Perfis de acesso; para abrir o Lever Gestão,
        o cargo precisa ter nível Gerente ou acima.
      </p>
      {error && <p className="error">{error.message}</p>}
      {data?.map((p) => (
        <label key={p.id} className="acc-check">
          <input type="checkbox" checked={sel.includes(p.id)}
            onChange={(e) => { setSaved(false); setSel(e.target.checked ? [...sel, p.id] : sel.filter((x) => x !== p.id)); }} />
          <span>{p.name}</span>
          <small className="muted">nível {LEVEL[p.role]} · {p.users} usuário{p.users === 1 ? '' : 's'}{p.role === 'seller' ? ' · não abre o Lever Gestão' : ''}</small>
        </label>
      ))}
      {save.error && <p className="error" role="alert">{save.error}</p>}
      <div className="row end" style={{ gap: '.5rem', alignItems: 'center' }}>
        {saved && !dirty && <small className="muted" role="status">Salvo.</small>}
        <button type="button" disabled={!dirty || save.busy} onClick={() => save.run()}>{save.busy ? 'Salvando…' : 'Salvar quem libera crédito'}</button>
      </div>
    </section>
  );
}

/** Estoque: quem vê os saldos, movimenta, define o mínimo e recebe o aviso (abre a configuração dos indicadores). */
function StockAccess() {
  const { data, reload } = useStockCfg();
  const [open, setOpen] = useState(false);
  const names = new Map((data?.profiles ?? []).map((p) => [p.id, p.name]));
  const who = (v: string[] | null | undefined, def: string) => (v == null ? `Padrão (${def})` : v.length ? v.map((id) => names.get(id) ?? '?').join(', ') : 'Ninguém além do administrador');
  return (
    <section className="card stack" aria-label="Estoque: quem vê e quem movimenta" style={{ marginTop: '1.5rem' }}>
      <div className="row between">
        <h2 style={{ margin: 0 }}>📦 Estoque: quem vê e quem movimenta</h2>
        <button type="button" className="secondary" onClick={() => setOpen(true)}>Configurar</button>
      </div>
      <p className="muted" style={{ margin: 0 }}>Indicadores {data ? `${data.labels.ea}, ${data.labels.sc}, ${data.labels.ed}, ${data.labels.em}, ${data.labels.np}/${data.labels.nc}` : ''} da tela de Produtos.
        Quem não vê os saldos enxerga só o disponível ({data?.labels.ed ?? 'ED'}), também na proposta e no pedido.</p>
      {data?.perm && (
        <ul className="acc-stock">
          <li><b>Ver saldos:</b> {who(data.perm.view, 'todos')}</li>
          <li><b>Movimentar:</b> {who(data.perm.move, 'gerente para cima')}</li>
          <li><b>Definir o mínimo:</b> {who(data.perm.min, 'gerente para cima')}</li>
          <li><b>Aviso de mínimo:</b> {data.minAlert === false ? 'desligado' : who(data.perm.alert, 'gerente para cima')}</li>
          <li><b>Venda além do disponível:</b> {{ none: 'não avisa', warn: 'avisa', block: 'bloqueia' }[data.oversell]}</li>
        </ul>
      )}
      {open && <IndicadoresDialog onClose={() => { setOpen(false); reload(); }} />}
    </section>
  );
}
