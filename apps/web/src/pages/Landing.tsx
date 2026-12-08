import { Link } from 'react-router-dom';
import { COMPANY, WHATSAPP_CONTACT } from '../lib/company';

const waHref = `https://wa.me/${WHATSAPP_CONTACT.number}?text=${encodeURIComponent('Olá! Quero conhecer a Lever 360.')}`;

const MODULES = [
  { icon: '🗂️', title: 'Funil de vendas (Kanban)', text: 'Vários funis, etapas do seu jeito e cards que mudam de cor quando o lead fica parado. Nenhuma oportunidade esquecida.' },
  { icon: '💬', title: 'Atendimento no WhatsApp', text: 'API oficial da Meta. As conversas chegam no sistema, ligadas ao lead, e cada vendedor atende as suas.' },
  { icon: '📄', title: 'Propostas', text: 'Monte propostas com o seu catálogo de produtos e envie o link ao cliente por WhatsApp ou e-mail.' },
  { icon: '🎯', title: 'Metas e ranking', text: 'Metas por vendedor com o ritmo do mês, quanto falta por dia e ranking do time.' },
  { icon: '📣', title: 'Campanhas', text: 'E-mail, WhatsApp e SMS para a sua base, com descadastro automático e histórico de envios.' },
  { icon: '📊', title: 'Indicadores', text: 'Visão do gestor e visão pessoal do vendedor: negócios ganhos, propostas abertas, previsão e muito mais.' },
];

const WORKS_FOR_YOU = [
  'Mensagem nova no WhatsApp vira lead no funil, já com responsável.',
  'O card avisa quando o cliente está há dias sem contato.',
  'A resposta pelo WhatsApp conta como contato e zera o prazo de inatividade.',
  'O vendedor vê só os seus leads, propostas e conversas; o gestor vê tudo.',
];

export function Landing() {
  return (
    <div className="lp">
      <header className="lp-nav">
        <span className="lp-logo"><span className="lp-logo-mark" aria-hidden>L</span>Lever 360</span>
        <nav className="row">
          <a href={waHref} target="_blank" rel="noopener noreferrer" className="lp-link">Fale com a gente</a>
          <Link to="/login" className="lp-btn ghost">Entrar</Link>
        </nav>
      </header>

      <section className="lp-hero">
        <div className="lp-hero-text">
          <p className="lp-kicker">Gestão comercial de ponta a ponta</p>
          <h1>Do primeiro contato à venda fechada, num sistema só.</h1>
          <p className="lp-sub">
            Funil, atendimento no WhatsApp, propostas, metas e campanhas conectados entre si.
            As ferramentas conversam, e o sistema trabalha para o seu time comercial.
          </p>
          <div className="row lp-cta">
            <a href={waHref} target="_blank" rel="noopener noreferrer" className="lp-btn wa">Conversar no WhatsApp</a>
            <Link to="/login" className="lp-btn ghost">Já sou cliente</Link>
          </div>
        </div>
        <div className="lp-mock" aria-hidden>
          <div className="lp-mock-col"><b>Novo lead</b><span className="lp-mock-card">Indústria Norte<small>R$ 18.400</small></span><span className="lp-mock-card warn">Atacado Sul<small>5 dias sem contato</small></span></div>
          <div className="lp-mock-col"><b>Proposta</b><span className="lp-mock-card">Loja Centro<small>R$ 42.000</small></span></div>
          <div className="lp-mock-col"><b>Ganho</b><span className="lp-mock-card ok">Distribuidora Leste<small>R$ 67.900</small></span></div>
          <div className="lp-mock-chat"><span>Olá! Quero um orçamento de 500 caixas.</span><span className="out">Claro! Já te mando a proposta.</span></div>
        </div>
      </section>

      <section className="lp-section">
        <h2>Tudo o que o time comercial precisa</h2>
        <div className="lp-grid">
          {MODULES.map((m) => (
            <article key={m.title} className="lp-card">
              <span className="lp-icon" aria-hidden>{m.icon}</span>
              <h3>{m.title}</h3>
              <p>{m.text}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="lp-section lp-split">
        <div>
          <h2>Um sistema que trabalha para você</h2>
          <p className="lp-sub">Menos planilha e menos cobrança manual: o próprio sistema organiza, avisa e mede.</p>
        </div>
        <ul className="lp-checks">
          {WORKS_FOR_YOU.map((t) => <li key={t}>{t}</li>)}
        </ul>
      </section>

      <section className="lp-section">
        <h2>Como começar</h2>
        <ol className="lp-steps">
          <li><b>Conversa rápida</b><span>Entendemos como o seu time vende hoje.</span></li>
          <li><b>Configuração</b><span>Criamos a conta da sua empresa, os funis e os acessos do time.</span></li>
          <li><b>Time vendendo</b><span>Conectamos o WhatsApp e acompanhamos as primeiras semanas.</span></li>
        </ol>
      </section>

      <section className="lp-final">
        <h2>Vamos colocar o seu comercial no ritmo?</h2>
        <p className="lp-sub">Fale com a gente pelo WhatsApp ou por e-mail.</p>
        <div className="row lp-cta">
          <a href={waHref} target="_blank" rel="noopener noreferrer" className="lp-btn wa">WhatsApp {WHATSAPP_CONTACT.display}</a>
          <a href={`mailto:${COMPANY.email}`} className="lp-btn ghost">{COMPANY.email}</a>
        </div>
      </section>
    </div>
  );
}
