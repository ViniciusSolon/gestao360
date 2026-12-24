import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiError, useSubmit } from '../lib/api';

/**
 * Login. Não há cadastro público: as empresas são cadastradas pela equipe da
 * plataforma, e cada pessoa recebe um link para definir a própria senha.
 */
export function AuthPage(_props: { mode: 'login' }) {
  const nav = useNavigate();
  const [f, setF] = useState({ email: '', password: '' });
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    await api('/auth/login', { method: 'POST', body: f });
    nav('/app');
  });

  return (
    <>
    <Link to="/" className="auth-brand" aria-label="Lever 360: página inicial">
      <img src="/icons/icon.svg" alt="" width={40} height={40} /> <span>Lever 360</span>
    </Link>
    <div className="auth card">
      <h1>Entrar</h1>
      <form className="stack" onSubmit={submit.run}>
        <label>E-mail<input required type="email" autoComplete="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label>Senha<input required type="password" autoComplete="current-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        <Link to={`/esqueci-senha${f.email ? `?email=${encodeURIComponent(f.email)}` : ''}`} className="forgot-link">Esqueci minha senha</Link>
        {submit.error && <div className="error">{submit.error}</div>}
        <button disabled={submit.busy}>{submit.busy ? 'Entrando…' : 'Entrar'}</button>
      </form>
      <p className="muted" style={{ fontSize: '.85rem' }}>
        Ainda não tem acesso? Peça ao responsável pela sua empresa, ou fale com a nossa equipe.
      </p>
    </div>
    </>
  );
}

/** "Esqueci minha senha": pede o e-mail e manda o link (a resposta é sempre a mesma). */
export function ForgotPassword() {
  const [qs] = useSearchParams();
  const [email, setEmail] = useState(qs.get('email') ?? '');
  const [sent, setSent] = useState<string | null>(null);
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const r = await api<{ message: string }>('/auth/password/forgot', { method: 'POST', body: { email } });
    setSent(r.message);
  });
  return (
    <div className="auth card">
      <h1>Esqueci minha senha</h1>
      {sent ? (
        <div className="stack">
          <p>{sent}</p>
          <p className="muted" style={{ fontSize: '.85rem' }}>O link vale por 1 hora. Não chegou? Peça ao administrador da sua empresa um link de nova senha (Organização → Usuários).</p>
          <Link to="/login">Voltar para o login</Link>
        </div>
      ) : (
        <form className="stack" onSubmit={submit.run}>
          <p className="muted" style={{ margin: 0 }}>Informe o e-mail da sua conta. Vamos mandar um link para você criar uma nova senha.</p>
          <label>E-mail<input required type="email" autoComplete="email" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          {submit.error && <div className="error">{submit.error}</div>}
          <button disabled={submit.busy}>{submit.busy ? 'Enviando…' : 'Enviar link'}</button>
          <Link to="/login">Voltar para o login</Link>
        </form>
      )}
    </div>
  );
}

/** Página do link do e-mail: cria a nova senha (uso único). */
export function ResetPassword() {
  const [qs] = useSearchParams();
  const token = qs.get('token') ?? '';
  const [info, setInfo] = useState<{ name: string; email: string } | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!token) { setInvalid('Link incompleto.'); return; }
    api<{ name: string; email: string }>(`/auth/password/reset?token=${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((e: ApiError) => setInvalid(e.message));
  }, [token]);
  const mismatch = !!confirm && pw !== confirm;
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== confirm) throw new Error('As senhas não conferem.');
    await api('/auth/password/reset', { method: 'POST', body: { token, password: pw } });
    setDone(true);
  });
  return (
    <div className="auth card">
      <h1>Criar nova senha</h1>
      {done ? (
        <div className="stack">
          <p>Pronto! Sua senha foi trocada. Por segurança, você saiu de todos os aparelhos.</p>
          <Link to="/login"><button style={{ width: '100%' }}>Entrar com a nova senha</button></Link>
        </div>
      ) : invalid ? (
        <div className="stack">
          <p className="error">{invalid}</p>
          <Link to="/esqueci-senha">Pedir um novo link</Link>
        </div>
      ) : !info ? <p className="muted">Carregando…</p> : (
        <form className="stack" onSubmit={submit.run}>
          <p className="muted" style={{ margin: 0 }}>Conta de <b>{info.name}</b> ({info.email})</p>
          <label>Nova senha
            <input required type="password" minLength={10} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <span className="muted" style={{ fontSize: '.8rem' }}>Mínimo de 10 caracteres</span>
          </label>
          <label>Confirmar nova senha
            <input required type="password" minLength={10} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-invalid={mismatch} />
            {mismatch && <span className="error">As senhas não conferem.</span>}
          </label>
          {submit.error && <div className="error">{submit.error}</div>}
          <button disabled={submit.busy || mismatch}>{submit.busy ? 'Salvando…' : 'Salvar nova senha'}</button>
        </form>
      )}
    </div>
  );
}
