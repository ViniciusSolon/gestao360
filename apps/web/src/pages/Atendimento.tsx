import { useState } from 'react';
import { Link } from 'react-router-dom';
import { can } from '../lib/api';
import { useSession } from '../lib/session';

/**
 * Atendimento: caixa de entrada unificada de WhatsApp e e-mail.
 * A interface está pronta; as contas ainda serão conectadas, então as listas
 * mostram o estado vazio com o que falta para começar a receber mensagens.
 */
export function Atendimento({ channel }: { channel: 'whatsapp' | 'email' }) {
  const { me } = useSession();
  const [filter, setFilter] = useState<'all' | 'unread' | 'mine'>('mine');
  const [q, setQ] = useState('');
  const isWa = channel === 'whatsapp';
  const title = isWa ? 'WhatsApp' : 'Caixa de e-mail';
  return (
    <div className="inbox">
      <aside className="inbox-list">
        <div className="inbox-list-head">
          <h1>{title}</h1>
          <span className="badge">{isWa ? 'Não conectado' : 'Não conectada'}</span>
        </div>
        <input type="search" placeholder={isWa ? 'Buscar conversa ou contato' : 'Buscar e-mail'} aria-label="Buscar" value={q} onChange={(e) => setQ(e.target.value)} disabled />
        <div className="seg inbox-filters" role="group" aria-label="Filtro">
          {([['mine', 'Minhas'], ['unread', 'Não lidas'], ['all', 'Todas']] as const).map(([k, l]) => (
            <button key={k} type="button" className={filter === k ? 'on' : ''} aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        <div className="inbox-empty-list">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="inbox-skel" aria-hidden>
              <span className="sk-avatar" /><span className="sk-lines"><span /><span /></span>
            </div>
          ))}
        </div>
      </aside>

      <section className="inbox-thread">
        <div className="inbox-empty">
          <div className={`inbox-icon ${isWa ? 'wa' : 'mail'}`} aria-hidden>{isWa ? '💬' : '✉'}</div>
          <h2>{isWa ? 'Converse com seus leads pelo WhatsApp, aqui dentro' : 'Seus e-mails com clientes, junto do funil'}</h2>
          <p className="muted">
            {isWa
              ? 'Quando o número da empresa for conectado, as conversas chegam aqui: cada conversa fica ligada ao lead, você responde sem sair do sistema e a resposta conta como contato (zera o prazo de inatividade do card).'
              : 'Quando a caixa de e-mail for conectada, os e-mails trocados com os leads aparecem aqui e na página de cada lead, e contam como contato na regra de inatividade.'}
          </p>
          <ul className="inbox-steps">
            {isWa ? <>
              <li>Conversas separadas por vendedor (cada um vê as suas)</li>
              <li>Ligação automática com o lead pelo telefone</li>
              <li>Atalho para criar proposta e agendar retorno</li>
            </> : <>
              <li>Entrada e enviados ligados ao lead pelo e-mail</li>
              <li>Responder e encaminhar sem sair do sistema</li>
              <li>Modelos de resposta da empresa</li>
            </>}
          </ul>
          {can(me.user.role, 'admin')
            ? <button type="button" disabled title="Disponível em breve">Conectar {isWa ? 'WhatsApp' : 'e-mail'} (em breve)</button>
            : <p className="muted" style={{ fontSize: '.85rem' }}>Um administrador da sua empresa fará a conexão.</p>}
        </div>
      </section>

      <aside className="inbox-side">
        <h3>Lead da conversa</h3>
        <p className="muted">Ao abrir uma conversa, os dados do lead aparecem aqui: etapa do funil, valor, propostas e próximas atividades.</p>
        <Link to="/app/cadastros/leads">Ver meus leads</Link>
      </aside>
    </div>
  );
}
