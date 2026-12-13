import { useEffect, useMemo, useState } from 'react';
import { api, useApi, useSubmit } from '../lib/api';
import { GROUPS, ITEMS } from '../lib/access';
import { useSession } from '../lib/session';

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
    </div>
  );
}
