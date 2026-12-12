import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from './api';

/**
 * Ligações recebidas pelo WhatsApp (API de chamadas da Meta).
 *
 * O áudio vai do navegador direto para a Meta (WebRTC). O servidor só passa a oferta de
 * conexão (SDP) que chegou no aviso da Meta e a nossa resposta:
 *   1. "answer"  → servidor fica com a ligação para esta pessoa e a Meta prepara o áudio;
 *   2. conexão de áudio pronta → "connect" → a Meta liga o áudio para o cliente.
 * Quem pode ver a conversa vê a ligação tocando; o primeiro que atender fica com ela.
 */

type Ringing = { id: string; conversation_id: string; created_at: string; sdp_offer: string; phone: string; contact_name: string | null };
type Phase = 'connecting' | 'active' | 'ended';
type Live = { call: Ringing; phase: Phase; startedAt: number | null; muted: boolean; message: string | null };

const POLL_MS = 3000;

export const fmtPhone = (p: string) => (p.startsWith('55') && p.length >= 12 ? `(${p.slice(2, 4)}) ${p.slice(4, -4)}-${p.slice(-4)}` : `+${p}`);
export const fmtDuration = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** Toque simples gerado no navegador (sem arquivo de áudio). */
function useRingtone(on: boolean) {
  useEffect(() => {
    if (!on) return;
    let ctx: AudioContext | null = null;
    try { ctx = new AudioContext(); } catch { return; }
    const ring = () => {
      if (!ctx || ctx.state === 'closed') return;
      const t0 = ctx.currentTime;
      for (const [freq, start] of [[440, 0], [480, 0], [440, 0.5], [480, 0.5]] as const) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.05, t0 + start);
        g.gain.setValueAtTime(0, t0 + start + 0.4);
        o.connect(g).connect(ctx.destination);
        o.start(t0 + start);
        o.stop(t0 + start + 0.4);
      }
    };
    ring();
    const timer = setInterval(ring, 3000);
    return () => { clearInterval(timer); ctx?.close().catch(() => {}); };
  }, [on]);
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

/** Cartão de ligação: toca em qualquer tela do sistema enquanto o WhatsApp estiver conectado. */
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
    setLive((l) => (l ? { ...l, phase: 'ended', message } : l));
  }, [cleanup]);

  // Durante a ligação: relógio e acompanhamento (cliente desligou?)
  useEffect(() => {
    if (!live || live.phase === 'ended') return;
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const watch = setInterval(async () => {
      try {
        const k = await api<{ status: string }>(`/whatsapp/calls/${live.call.id}`);
        if (['ended', 'missed', 'rejected', 'failed'].includes(k.status)) end('O cliente desligou');
      } catch { /* tenta de novo */ }
    }, POLL_MS);
    return () => { clearInterval(clock); clearInterval(watch); };
  }, [live?.call.id, live?.phase, end]);

  const answer = async (k: Ringing) => {
    setBusyId(k.id);
    dismissed.current.add(k.id);
    setRinging((r) => r.filter((x) => x.id !== k.id));
    setLive({ call: k, phase: 'connecting', startedAt: null, muted: false, message: null });
    try {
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
      await pc.setRemoteDescription({ type: 'offer', sdp: k.sdp_offer });
      await pc.setLocalDescription(await pc.createAnswer());
      await iceGatheringDone(pc);
      const sdp = pc.localDescription!.sdp;
      await api(`/whatsapp/calls/${k.id}/answer`, { method: 'POST', body: { sdp } });
      await connected(pc);
      await api(`/whatsapp/calls/${k.id}/connect`, { method: 'POST', body: { sdp } });
      setLive((l) => (l && l.call.id === k.id ? { ...l, phase: 'active', startedAt: Date.now() } : l));
    } catch (e) {
      const msg = e instanceof ApiError ? e.message
        : (e as Error)?.name === 'NotAllowedError' ? 'Libere o microfone no navegador para atender ligações'
        : (e as Error)?.message || 'Não foi possível atender';
      // Se já ficou com a ligação, avisa a Meta para não deixar o cliente esperando
      if (!(e instanceof ApiError && e.status === 409)) api(`/whatsapp/calls/${k.id}/hangup`, { method: 'POST' }).catch(() => {});
      end(msg);
    } finally {
      setBusyId(null);
    }
  };

  const reject = async (k: Ringing) => {
    dismissed.current.add(k.id);
    setRinging((r) => r.filter((x) => x.id !== k.id));
    try { await api(`/whatsapp/calls/${k.id}/reject`, { method: 'POST' }); } catch { /* outra pessoa já atendeu ou acabou */ }
  };

  const hangup = async () => {
    if (!live) return;
    try { await api(`/whatsapp/calls/${live.call.id}/hangup`, { method: 'POST' }); } catch { /* já terminou */ }
    end(null);
  };

  const toggleMute = () => {
    setLive((l) => {
      if (!l) return l;
      micRef.current?.getAudioTracks().forEach((t) => { t.enabled = l.muted; });
      return { ...l, muted: !l.muted };
    });
  };

  const showRinging = !live || live.phase === 'ended' ? ringing : [];
  useRingtone(showRinging.length > 0);

  if (!live && !ringing.length) return <audio ref={audioRef} autoPlay hidden />;
  const name = (k: Ringing) => k.contact_name || fmtPhone(k.phone);

  return (
    <div className="call-dock" role="region" aria-label="Ligações do WhatsApp">
      <audio ref={audioRef} autoPlay hidden />
      {live && (
        <div className={`call-card ${live.phase}`} role="status" aria-live="polite">
          <div className="call-head">
            <span className="call-icon" aria-hidden>📞</span>
            <div className="call-who">
              <strong>{name(live.call)}</strong>
              <span className="muted">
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
                <button type="button" className="danger" onClick={hangup}>Desligar</button>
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
              <span className="muted">Ligação pelo WhatsApp · {fmtPhone(k.phone)}</span>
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
