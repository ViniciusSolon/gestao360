import { Link, Outlet } from 'react-router-dom';

/** Dados da empresa que opera o sistema (aparecem nas páginas públicas). */
export const COMPANY = {
  brand: 'Lever 360',
  legalName: '70.499.389 VINICIUS SOLON CORDEIRO',
  cnpj: '70.499.389/0001-47',
  email: 'gestao@lever360.com.br',
  site: 'https://lever360.com.br',
};

/** WhatsApp comercial (botões "Fale com a gente"). */
export const WHATSAPP_CONTACT = { number: '5521969252843', display: '(21) 96925-2843' };

export function PublicFooter() {
  return (
    <footer className="public-footer">
      <span>{COMPANY.brand} · {COMPANY.legalName}</span>
      <span>CNPJ {COMPANY.cnpj}</span>
      <a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a>
      <Link to="/privacidade">Política de Privacidade</Link>
      <Link to="/termos">Termos de Uso</Link>
      <span>© {new Date().getFullYear()}</span>
    </footer>
  );
}

/** Páginas sem login (início, entrar, convite, nova senha, descadastro, termos) com o rodapé da empresa. */
export function PublicLayout() {
  return (
    <div className="public-page">
      <main className="public-main"><Outlet /></main>
      <PublicFooter />
    </div>
  );
}
