import { useState, type FormEvent } from 'react';
import { api, dateBR, useApi, useSubmit } from '../lib/api';

/**
 * Painel da plataforma › Equipe: contas do painel (não são as contas das empresas clientes).
 * Proprietário = dono da Lever: pode tudo e recupera a própria senha. Suporte = só consulta;
 * quem refaz o acesso dele é o Proprietário.
 */
type Role = 'superadmin' | 'support';
interface Member {
  id: string; email: string; name: string; role: Role; roleLabel: string; active: boolean;
  status: 'active' | 'pending' | 'inactive'; createdAt: string; inviteExpiresAt: string | null; invitedBy: string | null;
}
const STATUS: Record<Member['status'], string> = { active: 'Ativa', pending: 'Convite pendente', inactive: 'Desativada' };

export function AdminEquipe() {
  const { data, error, reload } = useApi<{ me: string; canManage: boolean; items: Member[] }>('/platform/team');
  const [inviting, setInviting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const act = useSubmit(async (fn: () => Promise<unknown>, ok: string) => { await fn(); setMsg(ok); reload(); });

  return (
    <section className="stack" aria-labelledby="eq-title">
      <div className="page-head">
        <h1 id="eq-title" style={{ margin: 0 }}>Equipe do painel</h1>
        {data?.canManage && <button onClick={() => { setInviting(true); setMsg(null); }}>+ Convidar pessoa</button>}
      </div>
      <div className="card stack eq-help">
        <p style={{ margin: 0 }}><b>Proprietário</b>: dono da Lever. Vê e altera tudo no painel, convida a equipe e recupera a própria senha por e-mail.</p>
        <p style={{ margin: 0 }}><b>Suporte</b>: só consulta os clientes. Se perder a senha ou o celular, um Proprietário refaz o acesso aqui.</p>
        <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>Estas contas são só do painel. O Proprietário e o Administrador de cada empresa cliente ficam dentro da Lever e não entram aqui.</p>
      </div>
      {error && <div className="error" role="alert">{error.message}</div>}
      {act.error && <div className="error" role="alert">{act.error}</div>}
      {msg && <div className="eq-ok" role="status">{msg}</div>}
      {data && (
        <div className="card table-wrap">
          <table>
            <thead><tr><th>Nome</th><th>E-mail</th><th>Cargo</th><th>Situação</th>{data.canManage && <th><span className="sr-only">Ações</span></th>}</tr></thead>
            <tbody>
              {data.items.map((m) => {
                const self = m.id === data.me;
                return (
                  <tr key={m.id} className={m.active ? '' : 'muted'}>
                    <td>{m.name}{self && <small className="muted"> (você)</small>}</td>
                    <td>{m.email}</td>
                    <td>
                      {data.canManage && !self && m.active ? (
                        <select aria-label={`Cargo de ${m.name}`} value={m.role} disabled={act.busy}
                          onChange={(e) => act.run(() => api(`/platform/team/${m.id}`, { method: 'PATCH', body: { role: e.target.value } }), `Cargo de ${m.name} alterado.`)}>
                          <option value="superadmin">Proprietário</option>
                          <option value="support">Suporte</option>
                        </select>
                      ) : m.roleLabel}
                    </td>
                    <td>
                      {STATUS[m.status]}
                      {m.status === 'pending' && <small className="muted"><br />{m.inviteExpiresAt ? `link vale até ${dateBR(m.inviteExpiresAt)}` : 'link vencido: reenvie'}</small>}
                    </td>
                    {data.canManage && (
                      <td className="row" style={{ gap: '.6rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        {!self && m.active && (
                          <button type="button" className="link-btn" disabled={act.busy} onClick={() => {
                            if (m.status === 'active' && !window.confirm(`Refazer o acesso de ${m.name}? A senha e o autenticador atuais deixam de valer na hora, e ${m.name} recebe um novo convite por e-mail.`)) return;
                            act.run(() => api(`/platform/team/${m.id}/invite`, { method: 'POST' }), m.status === 'pending' ? `Convite reenviado para ${m.email}.` : `Acesso refeito: ${m.name} recebeu um novo convite por e-mail.`);
                          }}>{m.status === 'pending' ? 'Reenviar convite' : 'Refazer acesso'}</button>
                        )}
                        {!self && (
                          <button type="button" className="link-btn" disabled={act.busy} onClick={() => {
                            if (m.active && !window.confirm(`Desativar ${m.name}? A pessoa sai do painel na hora.`)) return;
                            act.run(() => api(`/platform/team/${m.id}`, { method: 'PATCH', body: { active: !m.active } }), m.active ? `${m.name} desativado.` : `${m.name} reativado.`);
                          }}>{m.active ? 'Desativar' : 'Reativar'}</button>
                        )}
                        {self && <small className="muted">Senha: “Esqueci minha senha” no login</small>}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {inviting && <InviteDialog onClose={() => setInviting(false)} onDone={(email) => { setInviting(false); setMsg(`Convite enviado para ${email}. O link vale por 48 horas.`); reload(); }} />}
    </section>
  );
}

function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: (email: string) => void }) {
  const [f, setF] = useState({ name: '', email: '', role: 'support' as Role });
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/platform/team', { method: 'POST', body: f });
    onDone(f.email.trim().toLowerCase());
  });
  return (
    <div className="modal-bg" role="presentation" onClick={onClose}>
      <form className="card modal stack" role="dialog" aria-modal="true" aria-labelledby="eq-inv" onClick={(e) => e.stopPropagation()} onSubmit={save.run}>
        <h2 id="eq-inv" style={{ margin: 0 }}>Convidar para o painel</h2>
        <label>Nome<input required maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoFocus /></label>
        <label>E-mail<input required type="email" maxLength={200} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <fieldset className="stack eq-roles">
          <legend>Cargo</legend>
          <label className="chk"><input type="radio" name="role" checked={f.role === 'support'} onChange={() => setF({ ...f, role: 'support' })} /> <span><b>Suporte</b>: só consulta</span></label>
          <label className="chk"><input type="radio" name="role" checked={f.role === 'superadmin'} onChange={() => setF({ ...f, role: 'superadmin' })} /> <span><b>Proprietário</b>: pode tudo, inclusive convidar e desativar contas</span></label>
        </fieldset>
        <p className="muted" style={{ margin: 0, fontSize: '.85rem' }}>A pessoa recebe um link por e-mail para criar a senha e cadastrar o app autenticador (obrigatório).</p>
        {save.error && <div className="error" role="alert">{save.error}</div>}
        <div className="row" style={{ gap: '.5rem', justifyContent: 'flex-end' }}>
          <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
          <button disabled={save.busy}>{save.busy ? 'Enviando…' : 'Enviar convite'}</button>
        </div>
      </form>
    </div>
  );
}
