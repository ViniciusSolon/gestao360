import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, can, useApi, useSubmit } from '../lib/api';
import { useAccess } from '../lib/access';
import { useSession } from '../lib/session';

/** Botão do lead: coloca o lead numa automação com gatilho "Execução manual" (gerente ou acima). */
export function RunAutomationButton({ leadId }: { leadId: string }) {
  const { me } = useSession();
  const { has } = useAccess();
  const [open, setOpen] = useState(false);
  if (!can(me.user.role, 'manager') || !has('automacoes')) return null;
  return (
    <>
      <button type="button" className="secondary" onClick={() => setOpen(true)}>⚡ Executar automação</button>
      {open && <RunModal leadId={leadId} onClose={() => setOpen(false)} />}
    </>
  );
}

function RunModal({ leadId, onClose }: { leadId: string; onClose: () => void }) {
  const list = useApi<{ automations: { id: string; name: string; group: string | null }[] }>('/automations-manual');
  const [pick, setPick] = useState('');
  const [done, setDone] = useState(false);
  const run = useSubmit(async () => {
    await api(`/automations/${pick}/run`, { method: 'POST', body: { leadIds: [leadId] } });
    setDone(true);
  });
  const items = list.data?.automations ?? [];
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="card modal stack" role="dialog" aria-label="Executar automação" onClick={(e) => e.stopPropagation()}>
        <div className="row between"><h3>Executar automação</h3><button type="button" className="icon-btn" aria-label="Fechar" onClick={onClose}>✕</button></div>
        {done ? (
          <>
            <p role="status">✓ O lead entrou na automação. Acompanhe nos logs da automação.</p>
            <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" onClick={onClose}>Fechar</button></div>
          </>
        ) : (
          <>
            {list.loading && <p className="muted">Carregando…</p>}
            {list.data && !items.length && (
              <p className="muted">Nenhuma automação com o gatilho "Execução manual" está ligada. <Link to="/app/automacoes">Criar em Automações</Link></p>
            )}
            {!!items.length && (
              <label>Automação
                <select value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="" disabled>Escolha…</option>
                  {items.map((a) => <option key={a.id} value={a.id}>{a.group ? `${a.group} › ` : ''}{a.name}</option>)}
                </select>
              </label>
            )}
            {run.error && <p className="error">{run.error}</p>}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="secondary" onClick={onClose}>Cancelar</button>
              <button type="button" disabled={!pick || run.busy} onClick={() => run.run()}>Executar</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
