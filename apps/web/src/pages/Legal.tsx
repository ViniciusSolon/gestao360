import { Link } from 'react-router-dom';
import { COMPANY } from '../lib/company';

const UPDATED = '8 de dezembro de 2026';

function LegalPage({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <article className="legal">
      <Link to="/" className="lp-logo"><span className="lp-logo-mark" aria-hidden>L</span>{COMPANY.brand}</Link>
      <h1>{title}</h1>
      <p className="muted">Última atualização: {UPDATED}</p>
      {children}
    </article>
  );
}

const Who = () => (
  <p>
    <strong>{COMPANY.brand}</strong> é operada por <strong>{COMPANY.legalName}</strong>, CNPJ {COMPANY.cnpj} (“nós”).
    Contato, inclusive do encarregado de dados (LGPD): <a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a>.
  </p>
);

export function Privacy() {
  return (
    <LegalPage title="Política de Privacidade">
      <Who />
      <p>
        Esta política explica como tratamos dados pessoais no site {COMPANY.site} e no sistema {COMPANY.brand}
        (gestão comercial: funil de vendas, atendimento por WhatsApp, propostas, metas e campanhas), conforme a
        Lei Geral de Proteção de Dados (Lei 13.709/2018 — LGPD).
      </p>

      <h2>1. Nosso papel</h2>
      <ul>
        <li><strong>Controladores</strong>: dos dados de cadastro e acesso das pessoas que usam o sistema (usuários das empresas clientes) e de quem fala conosco pelos nossos canais.</li>
        <li><strong>Operadores</strong>: dos dados que as empresas clientes colocam no sistema sobre os clientes delas (leads, contatos, conversas de WhatsApp, propostas, campanhas). Nesses casos a empresa cliente é a controladora e nós tratamos os dados só para prestar o serviço, conforme as instruções dela.</li>
      </ul>

      <h2>2. Dados que tratamos</h2>
      <ul>
        <li><strong>Usuários do sistema</strong>: nome, e-mail, telefone, cargo, senha (guardada só como hash), registros de acesso (data, hora e IP) e ações feitas no sistema.</li>
        <li><strong>Dados inseridos pelas empresas clientes</strong>: nome, empresa, e-mail, telefone, CNPJ e histórico comercial dos contatos delas; mensagens de WhatsApp trocadas pelo número da empresa; propostas e campanhas.</li>
        <li><strong>Contato comercial</strong>: dados que você nos envia por WhatsApp ou e-mail.</li>
      </ul>

      <h2>3. Para que usamos e com qual base legal</h2>
      <ul>
        <li>Prestar o serviço contratado, criar e proteger contas, dar suporte — execução de contrato.</li>
        <li>Registros de acesso e segurança — obrigação legal (Marco Civil da Internet) e legítimo interesse na prevenção a fraudes.</li>
        <li>Responder contatos comerciais — procedimentos preliminares a contrato e legítimo interesse.</li>
        <li>Cobrança e obrigações fiscais — execução de contrato e obrigação legal.</li>
      </ul>
      <p>Não vendemos dados pessoais e não os usamos para publicidade de terceiros.</p>

      <h2>4. Com quem compartilhamos</h2>
      <p>Somente com fornecedores necessários para o serviço funcionar, que tratam os dados em nosso nome:</p>
      <ul>
        <li>Hospedagem do servidor (Hostinger);</li>
        <li>WhatsApp Business Platform (Meta), quando a empresa cliente conecta o próprio número;</li>
        <li>Envio de e-mails (Resend) e de SMS (Zenvia), quando a empresa cliente usa esses canais;</li>
        <li>Processamento de pagamentos da assinatura;</li>
        <li>Autoridades, quando houver obrigação legal ou ordem judicial.</li>
      </ul>
      <p>Alguns desses fornecedores podem tratar dados fora do Brasil, com as salvaguardas previstas na LGPD.</p>

      <h2>5. Segurança</h2>
      <p>
        Usamos conexão criptografada (HTTPS), senhas armazenadas com hash, tokens de integração cifrados, isolamento dos
        dados de cada empresa no banco de dados e controle de acesso por perfil (o vendedor só vê o que é dele).
        Nenhum sistema é 100% imune a incidentes; se algo relevante acontecer, avisaremos os afetados e a ANPD conforme a lei.
      </p>

      <h2>6. Por quanto tempo guardamos</h2>
      <p>
        Enquanto a conta estiver ativa. Após o encerramento do contrato, os dados da empresa cliente ficam disponíveis
        para exportação por um período combinado e depois são excluídos, exceto o que a lei obriga a manter (por exemplo,
        registros de acesso por 6 meses e documentos fiscais pelo prazo legal).
      </p>

      <h2>7. Cookies</h2>
      <p>
        Usamos apenas um cookie essencial de sessão, para manter você conectado, e guardamos no navegador a preferência de
        tema (claro ou escuro). Não usamos cookies de publicidade.
      </p>

      <h2>8. Seus direitos</h2>
      <p>
        Você pode pedir confirmação de tratamento, acesso, correção, anonimização, portabilidade, eliminação, informação
        sobre compartilhamentos e revogação de consentimento (art. 18 da LGPD), pelo e-mail{' '}
        <a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a>. Se os seus dados foram inseridos por uma empresa cliente
        (por exemplo, você é cliente dela), encaminharemos o pedido a essa empresa, que é a controladora. Você também pode
        reclamar à Autoridade Nacional de Proteção de Dados (ANPD).
      </p>

      <h2>9. Mudanças</h2>
      <p>Podemos atualizar esta política. A data no topo mostra a versão vigente; mudanças relevantes serão avisadas no sistema.</p>
    </LegalPage>
  );
}

export function Terms() {
  return (
    <LegalPage title="Termos de Uso">
      <Who />
      <p>Estes termos valem para o uso do sistema {COMPANY.brand}. Ao usar o sistema, você concorda com eles.</p>

      <h2>1. O serviço</h2>
      <p>
        {COMPANY.brand} é um sistema online de gestão comercial (funil de vendas, atendimento por WhatsApp, propostas,
        metas, indicadores e campanhas), oferecido por assinatura para empresas. Funcionalidades podem ser melhoradas,
        alteradas ou descontinuadas, com aviso quando a mudança for relevante.
      </p>

      <h2>2. Contas e acessos</h2>
      <ul>
        <li>A conta da empresa é criada pela nossa equipe; o responsável convida as pessoas do time e define os perfis de acesso.</li>
        <li>Cada pessoa é responsável por manter a própria senha em sigilo e pelas ações feitas com o seu acesso.</li>
        <li>A empresa cliente é responsável por remover os acessos de quem sair do time.</li>
      </ul>

      <h2>3. Plano e pagamento</h2>
      <p>
        Os planos, valores, limites (como número de usuários e de leads) e a forma de cobrança são os da proposta ou do
        contrato firmado com a empresa cliente. A falta de pagamento pode levar à suspensão do acesso, depois de aviso.
      </p>

      <h2>4. Uso permitido</h2>
      <ul>
        <li>Não use o sistema para spam, para enviar mensagens a quem não autorizou o contato ou para conteúdo ilegal.</li>
        <li>No WhatsApp, respeite as políticas da Meta (WhatsApp Business Messaging Policy e Commerce Policy). Mensagens fora da janela de 24 horas só podem ser enviadas com modelos aprovados pela Meta, e os custos dessas mensagens são cobrados pela Meta diretamente da empresa cliente.</li>
        <li>Nas campanhas, respeite os pedidos de descadastro (o sistema bloqueia novos envios para quem se descadastrou).</li>
        <li>Não tente acessar dados de outras empresas, burlar limites ou atrapalhar o funcionamento do sistema.</li>
      </ul>

      <h2>5. Dados da empresa cliente</h2>
      <p>
        Os dados que a empresa cliente coloca no sistema pertencem a ela. A empresa cliente é a controladora desses dados e
        responde por ter base legal para tratá-los (por exemplo, para contatar os seus leads). Nós atuamos como operadores,
        conforme a <Link to="/privacidade">Política de Privacidade</Link>.
      </p>

      <h2>6. Disponibilidade e suporte</h2>
      <p>
        Trabalhamos para manter o sistema disponível e com cópias de segurança, mas podem ocorrer interrupções para
        manutenção ou por falhas de terceiros (hospedagem, internet, Meta e outros provedores). Suporte pelo e-mail{' '}
        <a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a>.
      </p>

      <h2>7. Encerramento</h2>
      <p>
        A empresa cliente pode encerrar a assinatura conforme o contrato. Podemos suspender ou encerrar contas que violem
        estes termos. Após o encerramento, os dados ficam disponíveis para exportação pelo prazo combinado e depois são excluídos.
      </p>

      <h2>8. Responsabilidade</h2>
      <p>
        Não respondemos por decisões comerciais tomadas com base nas informações do sistema, nem por falhas causadas por
        terceiros ou por uso em desacordo com estes termos. Nada nestes termos afasta direitos garantidos por lei.
      </p>

      <h2>9. Propriedade intelectual</h2>
      <p>O software, a marca {COMPANY.brand} e o conteúdo do site são nossos. A assinatura dá direito de uso, não de cópia ou revenda.</p>

      <h2>10. Lei e foro</h2>
      <p>
        Estes termos seguem a lei brasileira. Fica eleito o foro da comarca do Rio de Janeiro/RJ, salvo quando a lei
        garantir outro foro.
      </p>
    </LegalPage>
  );
}
