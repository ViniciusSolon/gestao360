import { Link, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { GESTAO_BASE, GESTAO_MENU, gestaoItemByPath } from './menu';
import { GESTAO_SCREENS } from './screens';

/** Rotas do módulo Lever Gestão (/app/gestao/*). */
export function GestaoModule() {
  return (
    <Routes>
      <Route index element={<Navigate to={`${GESTAO_BASE}/dashboard`} replace />} />
      <Route path=":a" element={<GestaoScreen />} />
      <Route path=":a/:b" element={<GestaoScreen />} />
    </Routes>
  );
}

function GestaoScreen() {
  const { a, b } = useParams();
  const item = gestaoItemByPath(b ? `${a}/${b}` : a!);
  if (!item) {
    // grupo sem tela própria (ex.: /app/gestao/vendas): vai para a primeira aba
    const g = GESTAO_MENU.find((x) => x.key === a);
    return g ? <Navigate to={`${GESTAO_BASE}/${g.items[0].path}`} replace /> : <div className="center">Página não encontrada</div>;
  }
  const Screen = GESTAO_SCREENS[item.key];
  if (Screen) return <Screen />;
  return (
    <section className="gestao-soon" aria-labelledby="gs-title">
      <small className="muted">Lever Gestão · {item.group.label}</small>
      <h1 id="gs-title">{item.label}</h1>
      <div className="card stack gestao-soon-card">
        <span className="badge draft" style={{ alignSelf: 'flex-start' }}>Em breve</span>
        <p style={{ margin: 0 }}>{item.desc}</p>
        {item.integra && <p className="muted" style={{ margin: 0 }}>🔗 Integração com o Lever Vendas: {item.integra}</p>}
        <small className="muted">Disponível a partir do plano {item.plano} do Lever Gestão.</small>
      </div>
      {item.group.items.length > 1 && (
        <nav className="row wrap gestao-soon-links" aria-label={`Outras telas de ${item.group.label}`}>
          {item.group.items.filter((i) => i.key !== item.key).map((i) => <Link key={i.key} to={`${GESTAO_BASE}/${i.path}`}>{i.label}</Link>)}
        </nav>
      )}
    </section>
  );
}
