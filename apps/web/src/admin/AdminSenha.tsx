import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, useSubmit, type ApiError } from '../lib/api';

/** Painel da plataforma › "Esqueci minha senha": pede o e-mail e manda o link (a resposta é sempre a mesma). */
export function AdminForgotPassword() {
  const [qs] = useSearchParams();
  const [email, setEmail] = useState(qs.get('email') ?? '');
  const [sent, setSent] = useState<string | null>(null);
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    const r = await api<{ message: string }>('/platform/auth/password/forgot', { method: 'POST', body: { email } });
    setSent(r.message);
  });
  return (
    <div className="auth card admin">
      <h1>Esqueci minha senha</h1>
      <p className="muted">Painel da plataforma: só para Proprietários. Conta de Suporte? Peça a um Proprietário para refazer seu acesso em Equipe do painel.</p>
      {sent ? (
        <div className="stack">
          <p>{sent}</p>
          <p className="muted" style={{ fontSize: '.85rem' }}>
            O link vale por 1 hora. Para concluir, tenha em mãos o app autenticador ou um dos códigos de recuperação.
          </p>
          <Link to="/admin/login">Voltar para o login</Link>
        </div>
      ) : (
        <form className="stack" onSubmit={submit.run}>
          <p className="muted" style={{ margin: 0 }}>Informe o e-mail da sua conta do painel (não o da empresa cliente). Vamos mandar um link para você criar uma nova senha.</p>
          <label>E-mail<input required type="email" autoComplete="username" autoFocus value={email} onChange={(e) => setEmail(e.target.value)} /></label>
          {submit.error && <div className="error">{submit.error}</div>}
          <button disabled={submit.busy}>{submit.busy ? 'Enviando…' : 'Enviar link'}</button>
          <Link to="/admin/login">Voltar para o login</Link>
        </form>
      )}
    </div>
  );
}

/** Página do link do e-mail: nova senha + código do autenticador (ou de recuperação). */
export function AdminResetPassword() {
  const [qs] = useSearchParams();
  const token = qs.get('token') ?? '';
  const [info, setInfo] = useState<{ name: string; email: string } | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!token) { setInvalid('Link incompleto.'); return; }
    api<{ name: string; email: string }>(`/platform/auth/password/reset?token=${encodeURIComponent(token)}`)
      .then(setInfo)
      .catch((e: ApiError) => setInvalid(e.message));
  }, [token]);
  const mismatch = !!confirm && pw !== confirm;
  const submit = useSubmit(async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== confirm) throw new Error('As senhas não conferem.');
    try {
      await api('/platform/auth/password/reset', {
        method: 'POST',
        body: { token, password: pw, ...(useRecovery ? { recoveryCode: code } : { code: code.replace(/\s/g, '') }) },
      });
    } catch (err) {
      // link caiu (uso único, vencido ou muitas tentativas): mostra o caminho para pedir outro
      if ((err as ApiError).status === 410) setInvalid((err as ApiError).message);
      setCode('');
      throw err;
    }
    setPw(''); setConfirm(''); setCode('');
    setDone(true);
  });
  return (
    <div className="auth card admin">
      <h1>Criar nova senha</h1>
      <p className="muted">Painel da plataforma</p>
      {done ? (
        <div className="stack">
          <p>Pronto! A senha do painel foi trocada. Por segurança, todas as sessões abertas foram encerradas.</p>
          <Link to="/admin/login"><button style={{ width: '100%' }}>Entrar com a nova senha</button></Link>
        </div>
      ) : invalid ? (
        <div className="stack">
          <p className="error">{invalid}</p>
          <Link to="/admin/esqueci-senha">Pedir um novo link</Link>
        </div>
      ) : !info ? <p className="muted">Carregando…</p> : (
        <form className="stack" onSubmit={submit.run}>
          <p className="muted" style={{ margin: 0 }}>Conta de <b>{info.name}</b> ({info.email})</p>
          <label>Nova senha
            <input required type="password" minLength={14} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <span className="muted" style={{ fontSize: '.8rem' }}>Mínimo de 14 caracteres</span>
          </label>
          <label>Confirmar nova senha
            <input required type="password" minLength={14} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-invalid={mismatch} />
            {mismatch && <span className="error">As senhas não conferem.</span>}
          </label>
          <label>
            {useRecovery ? 'Código de recuperação' : 'Código de 6 dígitos do app autenticador'}
            <input required autoComplete="one-time-code" inputMode={useRecovery ? 'text' : 'numeric'}
              pattern={useRecovery ? undefined : '[0-9 ]{6,7}'} value={code} onChange={(e) => setCode(e.target.value)} />
            <span className="muted" style={{ fontSize: '.8rem' }}>Só o link do e-mail não basta: o código confirma que é você.</span>
          </label>
          {submit.error && <div className="error" role="alert">{submit.error}</div>}
          <button disabled={submit.busy || mismatch}>{submit.busy ? 'Salvando…' : 'Salvar nova senha'}</button>
          <button type="button" className="secondary" onClick={() => { setUseRecovery(!useRecovery); setCode(''); }}>
            {useRecovery ? 'Usar o app autenticador' : 'Usar código de recuperação'}
          </button>
        </form>
      )}
    </div>
  );
}
