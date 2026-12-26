import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, can, useApi, useSubmit } from '../../lib/api';
import { useSession } from '../../lib/session';

/**
 * Lever Gestão › Fiscal › Emissor de NF-e. Proprietário e administrador.
 *
 * Padrão: a empresa emite pela conta do Lever na Focus NFe, em 5 passos (dados fiscais,
 * certificado A1, numeração, nota de teste, produção). O cliente nunca mexe em token: o Lever
 * confere o certificado e cadastra a empresa na Focus. O arquivo e a senha do certificado vão
 * direto para a Focus e não ficam guardados no Lever.
 * Opção avançada: colar o token da própria conta na Focus (como antes).
 */
type Env = 'homologacao' | 'producao';
type Regime = 'simples' | 'normal';
interface Company {
  legalName: string | null; tradeName: string | null; stateReg: string | null; cityReg: string | null; taxRegime: 1 | 2 | 3 | 4 | null;
  email: string | null; phone: string | null; zip: string | null; street: string | null; number: string | null; complement: string | null;
  district: string | null; city: string | null; series: number; nextNumber: number | null;
}
interface Settings {
  mode: 'platform' | 'own';
  environment: Env; cnpj: string; uf: string; regime: Regime; icmsCode: string; pisCofinsCst: string;
  pisBp: number; cofinsBp: number; nature: string; tokenHint: string | null; updatedAt: string;
  company: Company;
  certificate: { cnpj: string; holder: string; validFrom: string; validUntil: string; daysLeft: number; expired: boolean; uploadedAt: string } | null;
  focus: { registered: boolean; tokens: Record<Env, boolean>; autoUpdate: boolean; syncedAt: string | null };
  homologOkAt: string | null;
  terms: { version: string | null; acceptedAt: string | null; current: boolean };
  webhookUrl: boolean;
}
interface Resp {
  serverReady: boolean; platformReady: boolean; termsVersion: string; configured: boolean;
  settings: Settings | null; usage: { month: number };
}

const UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
const ICMS: Record<Regime, [string, string][]> = {
  simples: [['102', '102 – Tributada pelo Simples sem permissão de crédito'], ['103', '103 – Isenção do ICMS no Simples para faixa de receita'],
    ['300', '300 – Imune'], ['400', '400 – Não tributada pelo Simples']],
  normal: [['00', '00 – Tributada integralmente (usa a alíquota de ICMS do produto)'], ['40', '40 – Isenta'], ['41', '41 – Não tributada']],
};
const PIS: [string, string][] = [
  ['49', '49 – Outras operações de saída'], ['99', '99 – Outras operações'], ['01', '01 – Tributável (alíquota básica)'], ['02', '02 – Tributável (alíquota diferenciada)'],
  ['04', '04 – Monofásica (revenda a alíquota zero)'], ['05', '05 – Substituição tributária'], ['06', '06 – Alíquota zero'], ['07', '07 – Isenta'],
  ['08', '08 – Sem incidência'], ['09', '09 – Com suspensão'],
];
const REGIMES: [number, string][] = [[1, 'Simples Nacional'], [4, 'Simples Nacional – MEI'], [2, 'Simples Nacional – excesso de sublimite'], [3, 'Regime normal (Lucro Presumido ou Real)']];
const digits = (v: string) => v.replace(/\D/g, '');
const cnpjFmt = (v: string) => digits(v).slice(0, 14).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{0,2}).*/, '$1.$2.$3/$4-$5');
const pctToBp = (v: string) => Math.round(Number(v.replace(',', '.')) * 100);
const bpToPct = (bp: number) => (bp / 100).toFixed(2).replace('.', ',');
const dateBR = (v: string) => new Date(v).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
const CERT_MAX = 200 * 1024;

/** Tributação padrão dos itens (igual nos dois jeitos de conectar). */
interface Tax { icms: string; pis: string; pisPct: string; cofinsPct: string; nature: string }
const taxOf = (s: Settings | null | undefined): Tax => ({
  icms: s?.icmsCode ?? '102', pis: s?.pisCofinsCst ?? '49', pisPct: bpToPct(s?.pisBp ?? 0), cofinsPct: bpToPct(s?.cofinsBp ?? 0), nature: s?.nature ?? 'Venda de mercadoria',
});
const taxBody = (t: Tax) => {
  const withRate = t.pis === '01' || t.pis === '02';
  return { icmsCode: t.icms, pisCofinsCst: t.pis, pisBp: withRate ? pctToBp(t.pisPct) : 0, cofinsBp: withRate ? pctToBp(t.cofinsPct) : 0, nature: t.nature.trim() };
};

function TaxFields({ id, regime, tax, set }: { id: string; regime: Regime; tax: Tax; set: (t: Tax) => void }) {
  useEffect(() => { if (!ICMS[regime].some(([c]) => c === tax.icms)) set({ ...tax, icms: ICMS[regime][0][0] }); }, [regime, tax, set]);
  const withRate = tax.pis === '01' || tax.pis === '02';
  return (
    <>
      <div className="fin-field fin-wide">
        <label htmlFor={`${id}-icms`}>{regime === 'simples' ? 'CSOSN do ICMS' : 'CST do ICMS'} (padrão dos itens)</label>
        <select id={`${id}-icms`} value={tax.icms} onChange={(e) => set({ ...tax, icms: e.target.value })}>
          {ICMS[regime].map(([c, l]) => <option key={c} value={c}>{l}</option>)}
        </select>
      </div>
      <div className="fin-field fin-wide">
        <label htmlFor={`${id}-pis`}>CST do PIS e da COFINS (padrão dos itens)</label>
        <select id={`${id}-pis`} value={tax.pis} onChange={(e) => set({ ...tax, pis: e.target.value })}>
          {PIS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
        </select>
      </div>
      {withRate && (
        <>
          <div className="fin-field"><label htmlFor={`${id}-pisp`}>Alíquota do PIS (%)</label>
            <input id={`${id}-pisp`} inputMode="decimal" value={tax.pisPct} onChange={(e) => set({ ...tax, pisPct: e.target.value })} placeholder="0,65" /></div>
          <div className="fin-field"><label htmlFor={`${id}-cofp`}>Alíquota da COFINS (%)</label>
            <input id={`${id}-cofp`} inputMode="decimal" value={tax.cofinsPct} onChange={(e) => set({ ...tax, cofinsPct: e.target.value })} placeholder="3,00" /></div>
        </>
      )}
      <div className="fin-field fin-wide">
        <label htmlFor={`${id}-nat`}>Natureza da operação</label>
        <input id={`${id}-nat`} maxLength={60} value={tax.nature} onChange={(e) => set({ ...tax, nature: e.target.value })} />
      </div>
    </>
  );
}

function Step({ n, title, done, locked, children }: { n: number; title: string; done: boolean; locked?: string | null; children: ReactNode }) {
  return (
    <section className={`card ped-sec em-step${done ? ' done' : ''}${locked ? ' locked' : ''}`} aria-labelledby={`em-step-${n}`}>
      <div className="ped-sec-head em-step-head">
        <span className="em-step-n" aria-hidden="true">{done ? '✓' : n}</span>
        <h2 id={`em-step-${n}`}>{n}. {title}{done && <span className="sr-only"> (concluído)</span>}</h2>
      </div>
      {locked ? <p className="muted" style={{ margin: 0 }}>{locked}</p> : children}
    </section>
  );
}

export function EmissorNfe() {
  const { me } = useSession();
  const admin = can(me.user.role, 'admin');
  const { data, error, reload } = useApi<Resp>(admin ? '/fiscal/settings' : null);
  const s = data?.settings;
  const platform = !s || s.mode === 'platform';

  return (
    <section className="stack fin" aria-labelledby="em-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Fiscal</small>
          <h1 id="em-title" style={{ margin: 0 }}>Emissor de NF-e</h1>
        </div>
        {data?.configured && (
          <span className={`ped-env ${s!.environment}`}>{s!.environment === 'producao' ? '● Emitindo em produção' : '● Em homologação (teste)'}</span>
        )}
      </div>

      {!admin ? (
        <div className="card"><p style={{ margin: 0 }}>Só o proprietário ou um administrador configura o emissor de notas.</p></div>
      ) : error ? (
        <div className="error" role="alert">{error.message}</div>
      ) : !data ? (
        <p className="muted">Carregando…</p>
      ) : (
        <>
          {!data.serverReady && <div className="error" role="alert">O servidor ainda não tem a chave para guardar os dados do emissor com segurança (CHANNEL_SECRETS_KEY). Fale com o suporte.</div>}
          {s?.certificate && <CertBanner c={s.certificate} />}
          {data.platformReady && platform ? (
            <PlatformSteps data={data} reload={reload} />
          ) : data.platformReady ? (
            <div className="card em-note">
              <p style={{ margin: 0 }}>
                Esta empresa usa a <b>opção avançada</b> (token da própria conta na Focus). Para emitir pela conta do Lever, sem mexer em token,
                preencha os dados fiscais abaixo e envie o certificado A1.
              </p>
              <PlatformSteps data={data} reload={reload} />
            </div>
          ) : (
            <div className="card em-note"><p style={{ margin: 0 }}>A emissão pela conta do Lever ainda não está ligada neste servidor. Por enquanto, conecte com o token da sua conta na Focus NFe.</p></div>
          )}
          <details className="card em-adv" open={!data.platformReady || s?.mode === 'own'}>
            <summary><b>Opção avançada:</b> usar o token da sua própria conta na Focus NFe</summary>
            <OwnTokenForm data={data} reload={reload} />
          </details>
          {data.configured && <p className="muted" style={{ margin: 0 }}>Notas emitidas em produção neste mês: <b>{data.usage.month}</b></p>}
        </>
      )}
    </section>
  );
}

function CertBanner({ c }: { c: NonNullable<Settings['certificate']> }) {
  if (c.expired) return <div className="error" role="alert">⛔ O certificado digital venceu em {dateBR(c.validUntil)}. A emissão de notas parou: envie o certificado renovado no passo 2.</div>;
  if (c.daysLeft <= 30) return <div className="em-warn" role="status">⚠ O certificado digital vence em {dateBR(c.validUntil)} ({c.daysLeft} dia{c.daysLeft === 1 ? '' : 's'}). Renove com a certificadora e envie o arquivo novo no passo 2.</div>;
  return null;
}

function PlatformSteps({ data, reload }: { data: Resp; reload: () => Promise<unknown> }) {
  const s = data.settings?.mode === 'platform' ? data.settings : null;
  const c = s?.company;
  const [f, setF] = useState({
    legalName: '', tradeName: '', cnpj: '', stateReg: '', cityReg: '', taxRegime: 1, email: '', phone: '', zip: '', street: '', number: '',
    complement: '', district: '', city: '', uf: '', series: '1', nextNumber: '',
  });
  const [tax, setTax] = useState<Tax>(taxOf(s));
  const [saved, setSaved] = useState<number | null>(null);
  const own = data.settings?.mode === 'own' ? data.settings : null;
  useEffect(() => {
    // vindo da opção avançada: aproveita o CNPJ, a UF e a tributação já informados
    if (own && !s) { setF((x) => ({ ...x, cnpj: x.cnpj || cnpjFmt(own.cnpj), uf: x.uf || own.uf })); setTax(taxOf(own)); return; }
    if (!s || !c) return;
    setF({
      legalName: c.legalName ?? '', tradeName: c.tradeName ?? '', cnpj: cnpjFmt(s.cnpj), stateReg: c.stateReg ?? '', cityReg: c.cityReg ?? '',
      taxRegime: c.taxRegime ?? 1, email: c.email ?? '', phone: c.phone ?? '', zip: c.zip ?? '', street: c.street ?? '', number: c.number ?? '',
      complement: c.complement ?? '', district: c.district ?? '', city: c.city ?? '', uf: s.uf, series: String(c.series), nextNumber: c.nextNumber ? String(c.nextNumber) : '',
    });
    setTax(taxOf(s));
  }, [s, c, own]);
  const regime: Regime = f.taxRegime === 3 ? 'normal' : 'simples';
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: k === 'taxRegime' ? Number(e.target.value) : e.target.value });

  const saveCompany = useSubmit(async (e: FormEvent, step: number) => {
    e.preventDefault();
    await api('/fiscal/company', { method: 'PUT', body: {
      legalName: f.legalName.trim(), tradeName: f.tradeName.trim() || undefined, cnpj: digits(f.cnpj), stateReg: f.stateReg.trim(),
      cityReg: f.cityReg.trim() || undefined, taxRegime: f.taxRegime, email: f.email.trim(), phone: f.phone, zip: f.zip, street: f.street.trim(),
      number: f.number.trim(), complement: f.complement.trim() || undefined, district: f.district.trim(), city: f.city.trim(), uf: f.uf,
      series: Number(f.series || 1), nextNumber: f.nextNumber ? Number(f.nextNumber) : null, ...taxBody(tax),
    } });
    await reload();
    setSaved(step);
    setTimeout(() => setSaved(null), 2500);
  });

  const step1 = !!c?.legalName;
  const step2 = !!s?.certificate && !s.certificate.expired && s.focus.tokens.homologacao;
  const step4 = !!s?.homologOkAt;
  const field = (k: keyof typeof f, label: string, o: { req?: boolean; wide?: boolean; ph?: string; max?: number; mode?: 'numeric' | 'email' | 'tel'; fmt?: (v: string) => string } = {}) => (
    <div className={`fin-field${o.wide ? ' fin-wide' : ''}`}>
      <label htmlFor={`emp-${k}`}>{label}{o.req && <> <abbr title="obrigatório">*</abbr></>}</label>
      <input id={`emp-${k}`} required={o.req} value={String(f[k])} maxLength={o.max ?? 120} placeholder={o.ph}
        inputMode={o.mode === 'numeric' ? 'numeric' : o.mode === 'tel' ? 'tel' : undefined} type={o.mode === 'email' ? 'email' : 'text'}
        onChange={(e) => setF({ ...f, [k]: o.fmt ? o.fmt(e.target.value) : e.target.value })} />
    </div>
  );

  return (
    <div className="em-steps">
      <Step n={1} title="Dados fiscais da empresa" done={step1}>
        <form onSubmit={(e) => saveCompany.run(e, 1)} className="stack" style={{ gap: '.6rem' }}>
          <div className="ped-fields">
            {field('legalName', 'Razão social', { req: true, wide: true })}
            {field('tradeName', 'Nome fantasia', { wide: true })}
            {field('cnpj', 'CNPJ', { req: true, mode: 'numeric', ph: '00.000.000/0000-00', fmt: cnpjFmt, max: 18 })}
            {field('stateReg', 'Inscrição estadual', { req: true, ph: 'só números, ou ISENTO', max: 20 })}
            {field('cityReg', 'Inscrição municipal', { max: 20 })}
            <div className="fin-field">
              <label htmlFor="emp-reg">Regime tributário <abbr title="obrigatório">*</abbr></label>
              <select id="emp-reg" value={f.taxRegime} onChange={set('taxRegime')}>
                {REGIMES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
            {field('email', 'E-mail fiscal', { req: true, mode: 'email', max: 160 })}
            {field('phone', 'Telefone com DDD', { req: true, mode: 'tel', max: 20 })}
            {field('zip', 'CEP', { req: true, mode: 'numeric', max: 9 })}
            {field('street', 'Logradouro', { req: true, wide: true })}
            {field('number', 'Número', { req: true, max: 20 })}
            {field('complement', 'Complemento', { max: 60 })}
            {field('district', 'Bairro', { req: true, max: 60 })}
            {field('city', 'Município', { req: true, max: 60 })}
            <div className="fin-field">
              <label htmlFor="emp-uf">UF <abbr title="obrigatório">*</abbr></label>
              <select id="emp-uf" required value={f.uf} onChange={set('uf')}>
                <option value="">Selecione</option>
                {UFS.map((u) => <option key={u}>{u}</option>)}
              </select>
            </div>
            <TaxFields id="emp" regime={regime} tax={tax} set={setTax} />
          </div>
          <small className="muted">Na dúvida sobre regime, CSOSN, CST e alíquotas, confirme com o seu contador.{s?.focus.registered && ' Ao salvar, os dados também são atualizados na Focus.'}</small>
          {saveCompany.error && <div className="error" role="alert">{saveCompany.error}</div>}
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="submit" disabled={saveCompany.busy || !data.serverReady}>{saveCompany.busy ? 'Salvando…' : 'Salvar dados fiscais'}</button>
            {saved === 1 && <span className="muted" role="status">✓ Salvo</span>}
          </div>
        </form>
      </Step>

      <Step n={2} title="Certificado digital A1" done={step2} locked={step1 ? null : 'Salve os dados fiscais primeiro.'}>
        {s && <CertStep s={s} termsVersion={data.termsVersion} reload={reload} />}
      </Step>

      <Step n={3} title="Numeração" done={step2} locked={step1 ? null : 'Salve os dados fiscais primeiro.'}>
        <form onSubmit={(e) => saveCompany.run(e, 3)} className="stack" style={{ gap: '.6rem' }}>
          <p className="muted" style={{ margin: 0 }}>Já emitia notas em outro sistema? Informe a série e o próximo número para continuar de onde parou. Se é a primeira nota, deixe como está.</p>
          <div className="ped-fields">
            <div className="fin-field"><label htmlFor="emp-series">Série</label>
              <input id="emp-series" inputMode="numeric" value={f.series} onChange={(e) => setF({ ...f, series: digits(e.target.value).slice(0, 3) })} /></div>
            <div className="fin-field"><label htmlFor="emp-next">Próximo número (produção)</label>
              <input id="emp-next" inputMode="numeric" value={f.nextNumber} placeholder="automático" onChange={(e) => setF({ ...f, nextNumber: digits(e.target.value).slice(0, 9) })} /></div>
          </div>
          {saveCompany.error && <div className="error" role="alert">{saveCompany.error}</div>}
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="submit" className="secondary" disabled={saveCompany.busy}>Salvar numeração</button>
            {saved === 3 && <span className="muted" role="status">✓ Salvo</span>}
          </div>
        </form>
      </Step>

      <Step n={4} title="Nota de teste em homologação" done={step4} locked={step2 ? null : 'Envie o certificado primeiro.'}>
        {step4 ? (
          <p style={{ margin: 0 }}>✓ Nota de teste autorizada em {dateBR(s!.homologOkAt!)}.</p>
        ) : (
          <p style={{ margin: 0 }}>
            Abra um pedido em <Link to="/app/gestao/vendas/pedidos">Vendas › Pedidos</Link> e clique em <b>Emitir NF-e</b>. A nota sai em homologação:
            sem valor fiscal e sem lançar nada em Receitas. Quando a SEFAZ autorizar, este passo fica concluído
            {s?.focus.autoUpdate ? ' sozinho.' : ' (use o botão Atualizar no pedido).'}
          </p>
        )}
      </Step>

      <Step n={5} title="Produção" done={s?.environment === 'producao'} locked={step4 ? null : 'Disponível depois da nota de teste autorizada.'}>
        {s && <EnvStep s={s} reload={reload} />}
      </Step>
    </div>
  );
}

function CertStep({ s, termsVersion, reload }: { s: Settings; termsVersion: string; reload: () => Promise<unknown> }) {
  const [file, setFile] = useState<File | null>(null);
  const [pw, setPw] = useState('');
  const [account, setAccount] = useState('');
  const [terms, setTerms] = useState(false);
  const [open, setOpen] = useState(!s.certificate || s.certificate.expired);
  const [fileKey, setFileKey] = useState(0);
  useEffect(() => { if (!s.certificate || s.certificate.expired) setOpen(true); }, [s.certificate]);
  const c = s.certificate;
  const sameCnpj = c && c.cnpj === s.cnpj;

  const send = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (!file) throw new Error('Escolha o arquivo do certificado (.pfx ou .p12).');
    if (file.size > CERT_MAX) throw new Error('Arquivo grande demais para um certificado A1.');
    const b64 = await new Promise<string>((ok, fail) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => fail(new Error('Não foi possível ler o arquivo.'));
      r.readAsDataURL(file);
    });
    try {
      await api('/fiscal/certificate', { method: 'POST', body: { file: b64, password: pw, accountPassword: account, acceptTerms: terms, termsVersion } });
    } finally {
      // senhas e arquivo saem da tela logo após o envio, dando certo ou não
      setPw(''); setAccount('');
    }
    setFile(null); setFileKey((k) => k + 1); setTerms(false); setOpen(false);
    await reload();
  });

  return (
    <div className="stack" style={{ gap: '.6rem' }}>
      {c && (
        <p className={`em-cert${c.expired ? ' bad' : ''}`} role="status">
          {c.expired ? '⛔ Vencido em ' : '✓ Válido até '}<b>{dateBR(c.validUntil)}</b> · {sameCnpj ? 'CNPJ ok' : 'CNPJ da matriz (mesma raiz)'} · {c.holder}
          <br /><small className="muted">Enviado em {dateBR(c.uploadedAt)}. {s.focus.autoUpdate ? 'Avisos automáticos da Focus ligados.' : ''}</small>
        </p>
      )}
      {!open ? (
        <div><button type="button" className="secondary" onClick={() => setOpen(true)}>Enviar certificado novo</button></div>
      ) : (
        <form onSubmit={(e) => send.run(e)} className="stack" style={{ gap: '.6rem' }}>
          <div className="ped-fields">
            <div className="fin-field fin-wide">
              <label htmlFor="cert-file">Arquivo do certificado A1 (.pfx ou .p12) <abbr title="obrigatório">*</abbr></label>
              <input key={fileKey} id="cert-file" type="file" accept=".pfx,.p12,application/x-pkcs12" required onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </div>
            <div className="fin-field">
              <label htmlFor="cert-pw">Senha do certificado <abbr title="obrigatório">*</abbr></label>
              <input id="cert-pw" type="password" autoComplete="off" required maxLength={200} value={pw} onChange={(e) => setPw(e.target.value)} />
            </div>
            <div className="fin-field">
              <label htmlFor="cert-acc">Sua senha do Lever <abbr title="obrigatório">*</abbr></label>
              <input id="cert-acc" type="password" autoComplete="current-password" required maxLength={200} value={account} onChange={(e) => setAccount(e.target.value)} />
              <small className="muted">Confirma que é você quem está enviando.</small>
            </div>
          </div>
          <div className="em-terms">
            <p style={{ margin: 0 }}>
              <b>Termo de autorização.</b> Autorizo o Lever a usar o certificado digital A1 da empresa <b>{s.company.legalName}</b> (CNPJ {cnpjFmt(s.cnpj)}) para
              emitir, em nome dela e por meio da Focus NFe, as notas fiscais pedidas no Lever pelos usuários autorizados da empresa. A empresa continua
              sendo a emitente e a responsável pelas notas; o Lever atua como intermediário. O arquivo e a senha do certificado não ficam guardados no
              Lever: vão direto para a Focus NFe. A autorização pode ser revogada a qualquer momento pelo suporte.
            </p>
            <label className="cob-radio"><input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} required /> Li e aceito o termo de autorização</label>
          </div>
          <small className="muted">O Lever confere a senha, se o certificado é A1 e-CNPJ, se o CNPJ é o da empresa e se está dentro da validade antes de enviar.</small>
          {send.error && <div className="error" role="alert">{send.error}</div>}
          <div className="row" style={{ gap: '.5rem' }}>
            <button type="submit" disabled={send.busy || !terms}>{send.busy ? 'Conferindo e enviando…' : 'Conferir e enviar'}</button>
            {c && <button type="button" className="secondary" onClick={() => setOpen(false)}>Cancelar</button>}
          </div>
        </form>
      )}
    </div>
  );
}

function EnvStep({ s, reload }: { s: Settings; reload: () => Promise<unknown> }) {
  const go = useSubmit(async (env: Env) => {
    if (env === 'producao' && !confirm('Ativar a PRODUÇÃO? As notas emitidas a partir de agora valem de verdade (e as parcelas entram em Receitas).')) return;
    await api('/fiscal/environment', { method: 'POST', body: { environment: env } });
    await reload();
  });
  return (
    <div className="stack" style={{ gap: '.6rem' }}>
      {s.environment === 'producao' ? (
        <>
          <p style={{ margin: 0 }}>✓ Emitindo notas de verdade. Autorizada, a nota fica no pedido (DANFE e XML) e as parcelas entram em Financeiro › Receitas.</p>
          <div><button type="button" className="secondary" disabled={go.busy} onClick={() => go.run('homologacao')}>Voltar para homologação (teste)</button></div>
        </>
      ) : (
        <>
          <p style={{ margin: 0 }}>Tudo certo com a nota de teste? Ative a produção para emitir as notas de verdade.</p>
          <div><button type="button" disabled={go.busy} onClick={() => go.run('producao')}>Ativar produção</button></div>
        </>
      )}
      {go.error && <div className="error" role="alert">{go.error}</div>}
    </div>
  );
}

/** Opção avançada: token da própria conta na Focus (como antes). */
function OwnTokenForm({ data, reload }: { data: Resp; reload: () => Promise<unknown> }) {
  const s = data.settings;
  const own = s?.mode === 'own' ? s : null;
  const [token, setToken] = useState('');
  const [env, setEnv] = useState<Env>('homologacao');
  const [cnpj, setCnpj] = useState('');
  const [uf, setUf] = useState('');
  const [regime, setRegime] = useState<Regime>('simples');
  const [tax, setTax] = useState<Tax>(taxOf(s));
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!s) return;
    setEnv(own ? own.environment : 'homologacao'); setCnpj(cnpjFmt(s.cnpj)); setUf(s.uf); setRegime(s.regime); setTax(taxOf(s));
  }, [s, own]);

  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (env === 'producao' && own?.environment !== 'producao'
      && !confirm('Mudar para PRODUÇÃO? As notas emitidas a partir de agora valem de verdade (e as parcelas entram em Receitas).')) return;
    if (s?.mode === 'platform' && !confirm('Trocar para o token da sua conta? A empresa deixa de emitir pela conta do Lever.')) return;
    await api('/fiscal/settings', { method: 'PUT', body: {
      ...(token.trim() ? { token: token.trim() } : {}), environment: env, cnpj: digits(cnpj), uf, regime, ...taxBody(tax),
    } });
    setToken('');
    await reload();
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  });
  const remove = useSubmit(async () => {
    if (!confirm('Desconectar o emissor? As notas já emitidas continuam nos pedidos.')) return;
    await api('/fiscal/settings', { method: 'DELETE' });
    await reload();
  });

  return (
    <form className="stack" style={{ gap: '.6rem', marginTop: '.75rem' }} onSubmit={(e) => save.run(e)}>
      <p className="muted" style={{ margin: 0 }}>
        Para quem já tem conta própria na Focus NFe: cadastre a empresa e o certificado no painel da Focus e cole aqui o token do ambiente escolhido.
      </p>
      <div className="ped-fields">
        <fieldset className="fin-field fin-wide cob-mode">
          <legend className="fin-label">Ambiente</legend>
          <label className="cob-radio"><input type="radio" name="em-env" checked={env === 'homologacao'} onChange={() => setEnv('homologacao')} /> Homologação (teste, sem valor fiscal)</label>
          <label className="cob-radio"><input type="radio" name="em-env" checked={env === 'producao'} onChange={() => setEnv('producao')} /> Produção (nota de verdade)</label>
        </fieldset>
        <div className="fin-field fin-wide">
          <label htmlFor="em-token">Token da API {env === 'producao' ? 'de produção' : 'de homologação'}{!own && <> <abbr title="obrigatório">*</abbr></>}</label>
          <input id="em-token" type="password" autoComplete="off" spellCheck={false} maxLength={200} value={token} onChange={(e) => setToken(e.target.value)}
            placeholder={own?.tokenHint ? `Guardado (${own.tokenHint}). Deixe em branco para manter.` : 'Cole o token do painel da Focus NFe'} required={!own} />
          <small className="muted">A Focus tem um token para cada ambiente. Ao salvar, o token é conferido na Focus.</small>
        </div>
        <div className="fin-field">
          <label htmlFor="em-cnpj">CNPJ do emitente <abbr title="obrigatório">*</abbr></label>
          <input id="em-cnpj" inputMode="numeric" required value={cnpj} onChange={(e) => setCnpj(cnpjFmt(e.target.value))} placeholder="00.000.000/0000-00" />
        </div>
        <div className="fin-field">
          <label htmlFor="em-uf">UF do emitente <abbr title="obrigatório">*</abbr></label>
          <select id="em-uf" required value={uf} onChange={(e) => setUf(e.target.value)}>
            <option value="">Selecione</option>
            {UFS.map((u) => <option key={u}>{u}</option>)}
          </select>
        </div>
        <fieldset className="fin-field fin-wide cob-mode">
          <legend className="fin-label">Regime tributário</legend>
          <label className="cob-radio"><input type="radio" name="em-reg" checked={regime === 'simples'} onChange={() => setRegime('simples')} /> Simples Nacional</label>
          <label className="cob-radio"><input type="radio" name="em-reg" checked={regime === 'normal'} onChange={() => setRegime('normal')} /> Regime normal (Lucro Presumido ou Real)</label>
        </fieldset>
        <TaxFields id="em" regime={regime} tax={tax} set={setTax} />
      </div>
      {save.error && <div className="error" role="alert">{save.error}</div>}
      {remove.error && <div className="error" role="alert">{remove.error}</div>}
      <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
        <button type="submit" className={own ? undefined : 'secondary'} disabled={save.busy || !data.serverReady}>{save.busy ? 'Conferindo na Focus…' : own ? 'Salvar' : 'Conectar com o meu token'}</button>
        {own && <button type="button" className="secondary" disabled={remove.busy} onClick={() => remove.run()}>Desconectar</button>}
        {saved && <span className="muted" role="status">✓ Salvo</span>}
      </div>
    </form>
  );
}
