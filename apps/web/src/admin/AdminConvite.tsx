import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { api, useSubmit, type ApiError } from '../lib/api';

/**
 * Ativação da conta do painel pelo convite: cria a senha, cadastra o app autenticador (QR gerado
 * aqui no navegador) e confirma com o código. Mostra os códigos de recuperação uma única vez.
 */
interface Info { name: string; email: string; roleLabel: string; otpauthUrl: string; secret: string }

export function AdminConvite() {
  const [qs] = useSearchParams();
  const token = qs.get('token') ?? '';
  const [info, setInfo] = useState<Info | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!token) { setInvalid('Link incompleto.'); return; }
    api<Info>(`/platform/auth/invite?token=${encodeURIComponent(token)}`)
      .then((i) => { setInfo(i); return QRCode.toDataURL(i.otpauthUrl, { margin: 1, width: 220 }); })
      .then(setQr)
      .catch((e: ApiError) => setInvalid(e.message));
  }, [token]);
  const mismatch = !!confirm && pw !== confirm;
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== confirm) throw new Error('As senhas não conferem.');
    try {
      const r = await api<{ recoveryCodes: string[] }>('/platform/auth/invite', { method: 'POST', body: { token, password: pw, code: code.replace(/\s/g, '') } });
      setPw(''); setConfirm(''); setCode(''); setInfo(null); setQr(null);
      setCodes(r.recoveryCodes);
    } catch (err) {
      if ((err as ApiError).status === 410) setInvalid((err as ApiError).message);
      setCode('');
      throw err;
    }
  });
  const group = (s: string) => s.replace(/(.{4})/g, '$1 ').trim();

  return (
    <div className="auth card admin conv">
      <h1>Ativar acesso ao painel</h1>
      <p className="muted">Painel da plataforma Lever 360</p>
      {codes ? (
        <div className="stack">
          <p><b>Pronto! Sua conta do painel está ativa.</b></p>
          <p>Guarde estes <b>códigos de recuperação</b> num lugar seguro (gerenciador de senhas ou papel). Cada um vale uma vez, para entrar se você ficar sem o celular. Eles não serão mostrados de novo.</p>
          <ul className="conv-codes">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ul>
          <button type="button" className="secondary" onClick={() => { void navigator.clipboard?.writeText(codes.join('\n')); }}>Copiar códigos</button>
          <label className="chk"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> Guardei os códigos</label>
          <Link to="/admin/login" aria-disabled={!saved} onClick={(e) => { if (!saved) e.preventDefault(); }}><button style={{ width: '100%' }} disabled={!saved}>Entrar no painel</button></Link>
        </div>
      ) : invalid ? (
        <div className="stack">
          <p className="error">{invalid}</p>
          <Link to="/admin/login">Ir para o login do painel</Link>
        </div>
      ) : !info ? <p className="muted">Carregando…</p> : (
        <form className="stack" onSubmit={submit.run}>
          <p className="muted" style={{ margin: 0 }}>Conta de <b>{info.name}</b> ({info.email}) · cargo <b>{info.roleLabel}</b></p>
          <h2 className="conv-step">1. Crie a senha</h2>
          <label>Nova senha
            <input required type="password" minLength={14} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <span className="muted" style={{ fontSize: '.8rem' }}>Mínimo de 14 caracteres</span>
          </label>
          <label>Confirmar senha
            <input required type="password" minLength={14} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-invalid={mismatch} />
            {mismatch && <span className="error">As senhas não conferem.</span>}
          </label>
          <h2 className="conv-step">2. Cadastre o app autenticador</h2>
          <p className="muted" style={{ margin: 0, fontSize: '.88rem' }}>No Google Authenticator, Authy ou 1Password, adicione uma conta lendo o QR code abaixo.</p>
          {qr && <img className="conv-qr" src={qr} alt="QR code para cadastrar no app autenticador" width={220} height={220} />}
          <details>
            <summary>Não consegue ler o QR? Digite a chave</summary>
            <code className="conv-secret">{group(info.secret)}</code>
          </details>
          <h2 className="conv-step">3. Confirme com o código</h2>
          <label>Código de 6 dígitos que aparece no app
            <input required autoComplete="one-time-code" inputMode="numeric" pattern="[0-9 ]{6,7}" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          {submit.error && <div className="error" role="alert">{submit.error}</div>}
          <button disabled={submit.busy || mismatch}>{submit.busy ? 'Ativando…' : 'Ativar acesso'}</button>
        </form>
      )}
    </div>
  );
}
