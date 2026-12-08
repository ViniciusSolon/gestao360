import { Outlet } from 'react-router-dom';

/** Dados da empresa que opera o sistema (aparecem nas páginas públicas). */
export const COMPANY = {
  legalName: '70.499.389 VINICIUS SOLON CORDEIRO',
  cnpj: '70.499.389/0001-47',
  email: 'gestao@lever360.com.br',
};

export function PublicFooter() {
  return (
    <footer className="public-footer">
      <span>{COMPANY.legalName}</span>
      <span>CNPJ {COMPANY.cnpj}</span>
      <a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a>
      <span>© {new Date().getFullYear()}</span>
    </footer>
  );
}

/** Páginas sem login (entrar, convite, nova senha, descadastro) com o rodapé da empresa. */
export function PublicLayout() {
  return (
    <div className="public-page">
      <main className="public-main"><Outlet /></main>
      <PublicFooter />
    </div>
  );
}
