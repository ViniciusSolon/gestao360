/**
 * "Conectar com a Meta" (cadastro incorporado do WhatsApp) no navegador.
 * O SDK do Facebook abre a janela da Meta; o cliente escolhe a conta e o número; a Meta
 * devolve um código de uso único (no FB.login) e a conta/número escolhidos (por mensagem
 * da janela). O servidor troca o código pelo token e confere tudo na Meta — nada daqui é
 * aceito sem essa conferência.
 */
declare global {
  interface Window { FB?: any; fbAsyncInit?: () => void }
}

export interface MetaSignupConfig { ready: boolean; appId: string | null; configId: string | null; graphVersion: string; unofficialReady?: boolean; unofficialSellers?: boolean; unofficialAllowed?: boolean }
export interface SignupResult { code: string; wabaId: string; phoneNumberId: string | null }

let loading: Promise<any> | null = null;

/** Carrega o SDK uma vez. Chame ANTES do clique: a janela da Meta só abre direto no clique. */
export function loadFacebookSdk(appId: string, version: string): Promise<any> {
  if (window.FB) return Promise.resolve(window.FB);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      window.fbAsyncInit = () => {
        window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version });
        resolve(window.FB);
      };
      const s = document.createElement('script');
      s.src = 'https://connect.facebook.net/en_US/sdk.js';
      s.async = true;
      s.defer = true;
      s.crossOrigin = 'anonymous';
      s.onerror = () => {
        loading = null;
        reject(new Error('Não foi possível carregar o login da Meta. Desative bloqueadores de anúncio para este site e tente de novo.'));
      };
      document.body.appendChild(s);
    });
  }
  return loading;
}

const FB_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*facebook\.com$/;

/** Abre a janela da Meta. `coexistence`: número que continua no app WhatsApp Business do celular. */
export function runEmbeddedSignup(FB: any, configId: string, coexistence: boolean): Promise<SignupResult> {
  return new Promise((resolve, reject) => {
    let code: string | null = null;
    let info: { wabaId: string; phoneNumberId: string | null } | null = null;
    let done = false;
    let timer: number | undefined;
    const end = (fn: () => void) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMsg);
      if (timer) window.clearTimeout(timer);
      fn();
    };
    const tryFinish = () => { if (code && info) { const r = { code, ...info }; end(() => resolve(r)); } };
    function onMsg(ev: MessageEvent) {
      if (!FB_ORIGIN.test(ev.origin)) return;
      let d: any;
      try { d = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data; } catch { return; }
      if (d?.type !== 'WA_EMBEDDED_SIGNUP') return;
      const ev2 = String(d.event ?? '');
      if (ev2.startsWith('FINISH')) {
        const w = String(d.data?.waba_id ?? '');
        const p = String(d.data?.phone_number_id ?? '');
        if (/^\d{5,30}$/.test(w)) info = { wabaId: w, phoneNumberId: /^\d{5,30}$/.test(p) ? p : null };
        tryFinish();
      } else if (ev2 === 'CANCEL') {
        end(() => reject(new Error('Cadastro na Meta interrompido antes do fim. Pode tentar de novo.')));
      } else if (ev2 === 'ERROR') {
        end(() => reject(new Error(`A Meta informou um erro: ${String(d.data?.error_message ?? 'erro desconhecido').slice(0, 200)}`)));
      }
    }
    window.addEventListener('message', onMsg);
    FB.login((resp: any) => {
      const c = resp?.authResponse?.code;
      if (typeof c === 'string' && c) {
        code = c;
        tryFinish();
        // a mensagem com a conta pode chegar logo depois do código
        timer = window.setTimeout(() => end(() => reject(new Error('A Meta não informou a conta escolhida. Tente de novo.'))), 15000);
      } else {
        end(() => reject(new Error('Login com a Meta cancelado.')));
      }
    }, {
      config_id: configId,
      response_type: 'code',
      override_default_response_type: true,
      extras: { setup: {}, featureType: coexistence ? 'whatsapp_business_app_onboarding' : '', sessionInfoVersion: '3' },
    });
  });
}
