import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from './api';

/**
 * Ligações pelo WhatsApp (API de chamadas da Meta).
 *
 * O áudio vai do navegador direto para a Meta (WebRTC). O servidor só passa as
 * "ofertas" e "respostas" de conexão (SDP) e as ações.
 *
 * Recebida: chega a oferta da Meta → "answer" (fica com a ligação e a Meta prepara o
 * áudio) → áudio conectado → "connect" (a Meta liga o áudio para o cliente).
 * Feita pela empresa: o navegador cria a oferta → a API pede à Meta para chamar o
 * cliente → a resposta da Meta chega pelo webhook e o navegador conecta o áudio →
 * quando o cliente atende, a ligação fica "em andamento".
 */

type Ringing = { id: string; conversation_id: string; created_at: string; sdp_offer: string; phone: string; contact_name: string | null };
type Party = { id: string | null; conversation_id: string; phone: string; contact_name: string | null };
type Phase = 'dialing' | 'connecting' | 'active' | 'ended';
type Live = { call: Party; out: boolean; phase: Phase; startedAt: number | null; muted: boolean; message: string | null };
type CallState = { id: string; direction: 'in' | 'out'; status: string; error: string | null; sdp_answer: string | null };

const POLL_MS = 3000;
const FINAL = ['ended', 'missed', 'rejected', 'failed'];

export const fmtPhone = (p: string) => (p.startsWith('55') && p.length >= 12 ? `(${p.slice(2, 4)}) ${p.slice(4, -4)}-${p.slice(-4)}` : `+${p}`);
export const fmtDuration = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** Pede ao cartão de ligação para ligar para o cliente desta conversa. */
export function startWhatsAppCall(p: { conversationId: string; phone: string; name: string | null }) {
  window.dispatchEvent(new CustomEvent('lever:call', { detail: p }));
}

/** Por que a ligação acabou, em português. */
function endMessage(k: CallState) {
  if (k.direction === 'out') {
    if (k.status === 'rejected') return 'O cliente recusou a ligação';
    if (k.status === 'missed') return 'O cliente não atendeu';
  }
  if (k.status === 'failed') return k.error ? `A ligação falhou: ${k.error}` : 'A ligação falhou';
  return 'O cliente desligou';
}

/** Toque simples gerado no navegador (sem arquivo de áudio). */
function useTone(kind: 'ring' | 'dial' | null) {
  useEffect(() => {
    if (!kind) return;
    let ctx: AudioContext | null = null;
    try { ctx = new AudioContext(); } catch { return; }
    const beep = () => {
      if (!ctx || ctx.state === 'closed') return;
      const t0 = ctx.currentTime;
      const parts = kind === 'ring' ? [[440, 0], [480, 0], [440, 0.5], [480, 0.5]] : [[425, 0]];
      for (const [freq, start] of parts) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = freq;
        g.gain.setValueAtTime(kind === 'ring' ? 0.05 : 0.03, t0 + start);
        g.gain.setValueAtTime(0, t0 + start + (kind === 'ring' ? 0.4 : 1));
        o.connect(g).connect(ctx.destination);
        o.start(t0 + start);
        o.stop(t0 + start + (kind === 'ring' ? 0.4 : 1));
      }
    };
    beep();
    const timer = setInterval(beep, kind === 'ring' ? 3000 : 5000);
    return () => { clearInterval(timer); ctx?.close().catch(() => {}); };
  }, [kind]);
}

/** Espera o navegador terminar de levantar os caminhos de rede (a Meta não aceita envio aos poucos). */
function iceGatheringDone(pc: RTCPeerConnection, ms = 4000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => { pc.removeEventListener('icegatheringstatechange', check); clearTimeout(timer); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

function connected(pc: RTCPeerConnection, ms = 15000) {
  const ok = () => pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
  if (ok()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (err?: Error) => {
      pc.removeEventListener('connectionstatechange', check);
      pc.removeEventListener('iceconnectionstatechange', check);
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    };
    const check = () => {
      if (ok()) finish();
      else if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') finish(new Error('Não foi possível conectar o áudio'));
    };
    const timer = setTimeout(() => finish(new Error('O áudio demorou demais para conectar')), ms);
    pc.addEventListener('connectionstatechange', check);
    pc.addEventListener('iceconnectionstatechange', check);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const micError = (e: unknown, verb: string) =>
  e instanceof ApiError ? e.message
    : (e as Error)?.name === 'NotAllowedError' ? `Libere o microfone no navegador para ${verb} ligações`
    : (e as Error)?.message || `Não foi possível ${verb}`;

/** Cartão de ligação: toca e liga em qualquer tela do sistema enquanto o WhatsApp estiver conectado. */
export function CallDock() {
  const [enabled, setEnabled] = useState(false);
  const [ringing, setRinging] = useState<Ringing[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const micRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const dismissed = useRef(new Set<string>());
  const liveRef = useRef<Live | null>(null);
  liveRef.current = live;

  // Só acompanha ligações se a empresa tiver o WhatsApp conectado
  useEffect(() => {
    api<{ connected: boolean }>('/whatsapp/status').then((s) => setEnabled(s.connected)).catch(() => setEnabled(false));
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<Ringing[]>('/whatsapp/calls/ringing');
        if (!stop) setRinging(r.filter((k) => !dismissed.current.has(k.id)));
      } catch { /* sem rede: tenta de novo no próximo ciclo */ }
    };
    tick();
    const t = setInterval(tick, POLL_MS);
    return () => { stop = true; clearInterval(t); };
  }, [enabled]);

  const cleanup = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    micRef.current?.getTracks().forEach((t) => t.stop());
    micRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
  }, []);
  useEffect(() => cleanup, [cleanup]);

  const end = useCallback((message: string | null) => {
    cleanup();
    setLive((l) => (l && l.phase !== 'ended' ? { ...l, phase: 'ended', message } : l));
  }, [cleanup]);

  /** Microfone + conexão de áudio, com o som do cliente tocando no navegador. */
  const openPeer = async () => {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    micRef.current = mic;
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
    pcRef.current = pc;
    mic.getTracks().forEach((t) => pc.addTrack(t, mic));
    pc.ontrack = (e) => {
      if (audioRef.current) {
        audioRef.current.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        audioRef.current.play().catch(() => {});
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') end('A conexão de áudio caiu');
    };
    return pc;
  };

  // Durante a ligação: relógio e acompanhamento (o cliente desligou, recusou, não atendeu?)
  const liveId = live?.call.id ?? null;
  const livePhase = live?.phase;
  useEffect(() => {
    if (!liveId || !livePhase || livePhase === 'ended') return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const watch = setInterval(async () => {
      try {
        const k = await api<CallState>(`/whatsapp/calls/${liveId}`);
        if (FINAL.includes(k.status)) end(endMessage(k));
      } catch { /* tenta de novo */ }
    }, POLL_MS);
    return () => { clearInterval(clock); clearInterval(watch); };
  }, [liveId, livePhase, end]);

  const answer = async (k: Ringing) => {
    setBusyId(k.id);
    dismissed.current.add(k.id);
    setRinging((r) => r.filter((x) => x.id !== k.id));
    setLive({ call: k, out: false, phase: 'connecting', startedAt: null, muted: false, message: null });
    try {
      const pc = await openPeer();
      await pc.setRemoteDescription({ type: 'offer', sdp: k.sdp_offer });
      await pc.setLocalDescription(await pc.createAnswer());
      await iceGatheringDone(pc);
      const sdp = pc.localDescription!.sdp;
      await api(`/whatsapp/calls/${k.id}/answer`, { method: 'POST', body: { sdp } });
      await connected(pc);
      await api(`/whatsapp/calls/${k.id}/connect`, { method: 'POST', body: { sdp } });
      setLive((l) => (l && l.call.id === k.id ? { ...l, phase: 'active', startedAt: Date.now() } : l));
    } catch (e) {
      // Se já ficou com a ligação, avisa a Meta para não deixar o cliente esperando
      if (!(e instanceof ApiError && e.status === 409)) api(`/whatsapp/calls/${k.id}/hangup`, { method: 'POST' }).catch(() => {});
      end(micError(e, 'atender'));
    } finally {
      setBusyId(null);
    }
  };

  /** Ligar para o cliente (precisa de permissão dele; a Meta confere). */
  const dial = useCallback(async (p: { conversationId: string; phone: string; name: string | null }) => {
    if (liveRef.current && liveRef.current.phase !== 'ended') return; // já em ligação
    const party: Party = { id: null, conversation_id: p.conversationId, phone: p.phone, contact_name: p.name };
    setLive({ call: party, out: true, phase: 'dialing', startedAt: null, muted: false, message: null });
    let id: string | null = null;
    try {
      const pc = await openPeer();
      await pc.setLocalDescription(await pc.createOffer());
      await iceGatheringDone(pc);
      const r = await api<{ id: string }>(`/whatsapp/conversations/${p.conversationId}/call`, { method: 'POST', body: { sdp: pc.localDescription!.sdp } });
      id = r.id;
      setLive((l) => (l ? { ...l, call: { ...l.call, id } } : l));
      // Espera a resposta de conexão da Meta e o cliente atender (até ~70 s)
      let applied = false;
      for (let i = 0; i < 70; i++) {
        if (pcRef.current !== pc) return; // desligou antes
        const k = await api<CallState>(`/whatsapp/calls/${id}`);
        if (k.sdp_answer && !applied) {
          await pc.setRemoteDescription({ type: 'answer', sdp: k.sdp_answer });
          applied = true;
        }
        if (k.status === 'active') {
          setLive((l) => (l && l.call.id === id ? { ...l, phase: 'active', startedAt: Date.now() } : l));
          return;
        }
        if (FINAL.includes(k.status)) { end(endMessage(k)); return; }
        await sleep(1000);
      }
      api(`/whatsapp/calls/${id}/hangup`, { method: 'POST' }).catch(() => {});
      end('O cliente não atendeu');
    } catch (e) {
      if (id) api(`/whatsapp/calls/${id}/hangup`, { method: 'POST' }).catch(() => {});
      end(micError(e, 'fazer'));
    }
  }, [end]);

  useEffect(() => {
    const on = (e: Event) => dial((e as CustomEvent).detail);
    window.addEventListener('lever:call', on);
    return () => window.removeEventListener('lever:call', on);
  }, [dial]);

  const reject = async (k: Ringing) => {
    dismissed.current.add(k.id);
    setRinging((r) => r.filter((x) => x.id !== k.id));
    try { await api(`/whatsapp/calls/${k.id}/reject`, { method: 'POST' }); } catch { /* outra pessoa já atendeu ou acabou */ }
  };

  const hangup = async () => {
    const id = live?.call.id;
    if (id) { try { await api(`/whatsapp/calls/${id}/hangup`, { method: 'POST' }); } catch { /* já terminou */ } }
    end(null);
  };

  const toggleMute = () => {
    setLive((l) => {
      if (!l) return l;
      micRef.current?.getAudioTracks().forEach((t) => { t.enabled = l.muted; });
      return { ...l, muted: !l.muted };
    });
  };

  const busy = !!live && live.phase !== 'ended';
  const showRinging = busy ? [] : ringing;
  useTone(showRinging.length > 0 ? 'ring' : live?.phase === 'dialing' ? 'dial' : null);

  if (!live && !ringing.length) return <audio ref={audioRef} autoPlay hidden />;
  const name = (k: { contact_name: string | null; phone: string }) => k.contact_name || fmtPhone(k.phone);

  return (
    <div className="call-dock" role="region" aria-label="Ligações do WhatsApp">
      <audio ref={audioRef} autoPlay hidden />
      {live && (
        <div className={`call-card ${live.phase}`} role="status" aria-live="polite">
          <div className="call-head">
            <span className={`call-icon ${live.phase === 'dialing' ? 'pulse' : ''}`} aria-hidden>📞</span>
            <div className="call-who">
              <strong>{name(live.call)}</strong>
              <span className="muted">
                {live.phase === 'dialing' && 'Chamando no WhatsApp…'}
                {live.phase === 'connecting' && 'Conectando o áudio…'}
                {live.phase === 'active' && live.startedAt && `Em ligação · ${fmtDuration(Math.max(0, Math.floor((now - live.startedAt) / 1000)))}`}
                {live.phase === 'ended' && (live.message ?? 'Ligação encerrada')}
              </span>
            </div>
          </div>
          <div className="call-actions">
            {live.phase !== 'ended' ? (
              <>
                <button type="button" className="secondary" onClick={toggleMute} disabled={live.phase !== 'active'} aria-pressed={live.muted}>
                  {live.muted ? 'Ativar microfone' : 'Silenciar'}
                </button>
                <button type="button" className="danger" onClick={hangup}>{live.phase === 'dialing' ? 'Cancelar' : 'Desligar'}</button>
              </>
            ) : (
              <button type="button" className="secondary" onClick={() => setLive(null)}>Fechar</button>
            )}
            <Link className="call-open" to={`/app/atendimento/whatsapp?c=${live.call.conversation_id}`}>Abrir conversa</Link>
          </div>
        </div>
      )}
      {showRinging.map((k) => (
        <div key={k.id} className="call-card ringing" role="alertdialog" aria-label={`Ligação de ${name(k)}`}>
          <div className="call-head">
            <span className="call-icon pulse" aria-hidden>📞</span>
            <div className="call-who">
              <strong>{name(k)}</strong>
              <span className="muted">WhatsApp · {fmtPhone(k.phone)}</span>
            </div>
          </div>
          <div className="call-actions">
            <button type="button" className="call-accept" onClick={() => answer(k)} disabled={!!busyId}>Atender</button>
            <button type="button" className="danger" onClick={() => reject(k)} disabled={busyId === k.id}>Recusar</button>
          </div>
        </div>
      ))}
    </div>
  );
}
