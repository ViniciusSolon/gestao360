import { useEffect, useState, type FormEvent } from 'react';
import { api, can, useApi, useSubmit } from '../../lib/api';
import { useSession } from '../../lib/session';

/**
 * Lever Gestão › Fiscal › Emissor de NF-e: conecta a conta da Focus NFe da empresa.
 * Proprietário e administrador. O token fica cifrado no servidor (só o final aparece aqui);
 * o certificado digital A1 é enviado no painel da própria Focus.
 */
type Env = 'homologacao' | 'producao';
type Regime = 'simples' | 'normal';
interface Settings {
  environment: Env; cnpj: string; uf: string; regime: Regime; icmsCode: string; pisCofinsCst: string;
  pisBp: number; cofinsBp: number; nature: string; tokenHint: string; updatedAt: string;
}
interface Resp { serverReady: boolean; configured: boolean; settings: Settings | null }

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
const digits = (v: string) => v.replace(/\D/g, '');
const cnpjFmt = (v: string) => digits(v).slice(0, 14).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{0,2}).*/, '$1.$2.$3/$4-$5');
const pctToBp = (v: string) => Math.round(Number(v.replace(',', '.')) * 100);
const bpToPct = (bp: number) => (bp / 100).toFixed(2).replace('.', ',');

export function EmissorNfe() {
  const { me } = useSession();
  const admin = can(me.user.role, 'admin');
  const { data, error, reload } = useApi<Resp>(admin ? '/fiscal/settings' : null);
  const [token, setToken] = useState('');
  const [env, setEnv] = useState<Env>('homologacao');
  const [cnpj, setCnpj] = useState('');
  const [uf, setUf] = useState('');
  const [regime, setRegime] = useState<Regime>('simples');
  const [icms, setIcms] = useState('102');
  const [pis, setPis] = useState('49');
  const [pisPct, setPisPct] = useState('0,00');
  const [cofinsPct, setCofinsPct] = useState('0,00');
  const [nature, setNature] = useState('Venda de mercadoria');
  const [saved, setSaved] = useState(false);
  const s = data?.settings;

  useEffect(() => {
    if (!s) return;
    setEnv(s.environment); setCnpj(cnpjFmt(s.cnpj)); setUf(s.uf); setRegime(s.regime); setIcms(s.icmsCode); setPis(s.pisCofinsCst);
    setPisPct(bpToPct(s.pisBp)); setCofinsPct(bpToPct(s.cofinsBp)); setNature(s.nature);
  }, [s]);
  useEffect(() => { if (!ICMS[regime].some(([c]) => c === icms)) setIcms(ICMS[regime][0][0]); }, [regime, icms]);

  const withRate = pis === '01' || pis === '02';
  const save = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (env === 'producao' && s?.environment !== 'producao'
      && !confirm('Mudar para PRODUÇÃO? As notas emitidas a partir de agora valem de verdade (e as parcelas entram em Receitas).')) return;
    await api('/fiscal/settings', { method: 'PUT', body: {
      ...(token.trim() ? { token: token.trim() } : {}), environment: env, cnpj: digits(cnpj), uf, regime, icmsCode: icms, pisCofinsCst: pis,
      pisBp: withRate ? pctToBp(pisPct) : 0, cofinsBp: withRate ? pctToBp(cofinsPct) : 0, nature: nature.trim(),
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
    <section className="stack fin" aria-labelledby="em-title">
      <div className="page-head fin-head">
        <div>
          <small className="muted">Lever Gestão · Fiscal</small>
          <h1 id="em-title" style={{ margin: 0 }}>Emissor de NF-e</h1>
        </div>
        {data?.configured && (
          <span className={`ped-env ${s!.environment}`}>{s!.environment === 'producao' ? '● Conectado em produção' : '● Conectado em homologação (teste)'}</span>
        )}
      </div>

      {!admin ? (
        <div className="card"><p style={{ margin: 0 }}>Só o proprietário ou um administrador conecta o emissor de notas.</p></div>
      ) : error ? (
        <div className="error" role="alert">{error.message}</div>
      ) : !data ? (
        <p className="muted">Carregando…</p>
      ) : (
        <div className="em-grid">
          <form className="card ped-sec" onSubmit={(e) => save.run(e)}>
            <div className="ped-sec-head"><h2>Conta da Focus NFe</h2></div>
            {!data.serverReady && <div className="error" role="alert">O servidor ainda não tem a chave para guardar o token com segurança (CHANNEL_SECRETS_KEY). Fale com o suporte.</div>}
            <div className="ped-fields">
              <fieldset className="fin-field fin-wide cob-mode">
                <legend className="fin-label">Ambiente</legend>
                <label className="cob-radio"><input type="radio" name="em-env" checked={env === 'homologacao'} onChange={() => setEnv('homologacao')} /> Homologação (teste, sem valor fiscal)</label>
                <label className="cob-radio"><input type="radio" name="em-env" checked={env === 'producao'} onChange={() => setEnv('producao')} /> Produção (nota de verdade)</label>
              </fieldset>
              <div className="fin-field fin-wide">
                <label htmlFor="em-token">Token da API {env === 'producao' ? 'de produção' : 'de homologação'}{!s && <> <abbr title="obrigatório">*</abbr></>}</label>
                <input id="em-token" type="password" autoComplete="off" spellCheck={false} maxLength={200} value={token} onChange={(e) => setToken(e.target.value)}
                  placeholder={s ? `Guardado (${s.tokenHint}). Deixe em branco para manter.` : 'Cole o token do painel da Focus NFe'} required={!s} />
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
              <div className="fin-field fin-wide">
                <label htmlFor="em-icms">{regime === 'simples' ? 'CSOSN do ICMS' : 'CST do ICMS'} (padrão dos itens)</label>
                <select id="em-icms" value={icms} onChange={(e) => setIcms(e.target.value)}>
                  {ICMS[regime].map(([c, l]) => <option key={c} value={c}>{l}</option>)}
                </select>
              </div>
              <div className="fin-field fin-wide">
                <label htmlFor="em-pis">CST do PIS e da COFINS (padrão dos itens)</label>
                <select id="em-pis" value={pis} onChange={(e) => setPis(e.target.value)}>
                  {PIS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
                </select>
              </div>
              {withRate && (
                <>
                  <div className="fin-field"><label htmlFor="em-pisp">Alíquota do PIS (%)</label>
                    <input id="em-pisp" inputMode="decimal" value={pisPct} onChange={(e) => setPisPct(e.target.value)} placeholder="0,65" /></div>
                  <div className="fin-field"><label htmlFor="em-cofp">Alíquota da COFINS (%)</label>
                    <input id="em-cofp" inputMode="decimal" value={cofinsPct} onChange={(e) => setCofinsPct(e.target.value)} placeholder="3,00" /></div>
                </>
              )}
              <div className="fin-field fin-wide">
                <label htmlFor="em-nat">Natureza da operação</label>
                <input id="em-nat" maxLength={60} value={nature} onChange={(e) => setNature(e.target.value)} />
              </div>
            </div>
            <small className="muted">Na dúvida sobre CSOSN, CST e alíquotas, confirme com o seu contador antes de emitir em produção.</small>
            {save.error && <div className="error" role="alert">{save.error}</div>}
            {remove.error && <div className="error" role="alert">{remove.error}</div>}
            <div className="row" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              <button type="submit" disabled={save.busy || !data.serverReady}>{save.busy ? 'Conferindo na Focus…' : data.configured ? 'Salvar' : 'Conectar'}</button>
              {data.configured && <button type="button" className="secondary" disabled={remove.busy} onClick={() => remove.run()}>Desconectar</button>}
              {saved && <span className="muted" role="status">✓ Salvo</span>}
            </div>
          </form>

          <aside className="card ped-sec em-help">
            <div className="ped-sec-head"><h2>Como conectar</h2></div>
            <ol>
              <li>Crie a conta na <b>Focus NFe</b> (focusnfe.com.br) — há 30 dias de teste grátis.</li>
              <li>No painel da Focus, cadastre a empresa e envie o <b>certificado digital A1</b> (arquivo .pfx e senha). O certificado fica com a Focus.</li>
              <li>Confira lá a <b>inscrição estadual</b>, a série e o próximo número da NF-e.</li>
              <li>Copie o <b>token de homologação</b>, cole aqui e conecte em homologação.</li>
              <li>Emita uma nota de teste num pedido (Vendas › Pedidos): sai sem valor fiscal e nada é lançado em Receitas.</li>
              <li>Tudo certo? Troque para <b>produção</b> com o token de produção.</li>
            </ol>
            <small className="muted">
              Os dados do emitente (razão social, endereço, IE) vêm do cadastro da empresa na Focus. Autorizada em produção, a nota fica no pedido
              (DANFE e XML) e as parcelas entram em Financeiro › Receitas.
            </small>
          </aside>
        </div>
      )}
    </section>
  );
}
