/** Aviso no fim de uma lista paginada: há mais itens no servidor (nada é cortado em silêncio). */
export function LoadMore({ p, shown, noun }: { p: { hasMore: boolean; loadMore: () => void; loadingMore: boolean }; shown: number; noun: string }) {
  if (!p.hasMore) return null;
  return (
    <div className="load-more" role="status">
      <span className="muted">Mostrando {shown} {noun}. Há mais no sistema.</span>
      <button type="button" className="secondary" disabled={p.loadingMore} onClick={p.loadMore}>
        {p.loadingMore ? 'Carregando…' : 'Carregar mais'}
      </button>
    </div>
  );
}
