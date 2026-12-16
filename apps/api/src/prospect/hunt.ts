import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { enqueue } from '../jobs/queue.js';
import { openSecret } from '../lib/secretbox.js';
import { ProviderError } from '../messaging/providers.js';
import { FakePlaces, LivePlaces, type PlacesProvider, type Rect } from './places.js';

/** Páginas por varredura: o Google devolve no máximo 3 páginas de 20 (60 lugares) por busca. */
export const MAX_PAGES = 3;
/** Varreduras (bairros/zonas) por caçada. */
export const MAX_SWEEPS = 80;
/** Caçadas rodando ao mesmo tempo por empresa. */
export const MAX_RUNNING = 2;

let fallback: PlacesProvider | null = null;
export function placesOf(deps: Deps): PlacesProvider {
  if (deps.places) return deps.places;
  fallback ??= deps.config.MESSAGING_MODE === 'fake' ? new FakePlaces(Number(process.env.FAKE_PLACES_DELAY_MS) || 0) : new LivePlaces();
  return fallback;
}

/** Dia de uso no fuso do Brasil (o limite "por dia" vira à meia-noite de Brasília). */
const TODAY = `(now() AT TIME ZONE 'America/Sao_Paulo')::date`;

/**
 * Reserva 1 chamada ao Google no limite diário da empresa. Atômico (uma única instrução):
 * duas caçadas em paralelo nunca passam do limite. false = limite atingido.
 */
export async function takeRequest(c: Client, tenantId: string, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  const r = await c.query(
    `INSERT INTO prospect_usage (tenant_id, day, requests) VALUES ($1, ${TODAY}, 1)
     ON CONFLICT (tenant_id, day) DO UPDATE SET requests = prospect_usage.requests + 1
       WHERE prospect_usage.requests < $2
     RETURNING requests`,
    [tenantId, limit],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function usedToday(c: Client, tenantId: string) {
  return Number((await c.query(`SELECT requests FROM prospect_usage WHERE tenant_id = $1 AND day = ${TODAY}`, [tenantId])).rows[0]?.requests ?? 0);
}

export async function loadProspectKey(c: Client, tenantId: string, channelKey: string | undefined) {
  const s = (await c.query('SELECT enabled, secret_enc, daily_limit FROM prospect_settings WHERE tenant_id = $1', [tenantId])).rows[0];
  if (!s?.enabled || !s.secret_enc || !channelKey) return null;
  return { key: openSecret(s.secret_enc, channelKey), dailyLimit: Number(s.daily_limit) };
}

const nextStep = (c: Client, tenantId: string, huntId: string, step: number) =>
  enqueue(c, { type: 'prospect.step', tenantId, payload: { huntId, step }, dedupeKey: `prospect:${huntId}:${step}` });

export async function startHunt(c: Client, tenantId: string, huntId: string) {
  await nextStep(c, tenantId, huntId, 0);
}

async function finish(c: Client, huntId: string, status: 'done' | 'failed' | 'limit', error: string | null = null) {
  await c.query(
    `UPDATE prospect_hunts SET status = $2, error = $3, finished_at = now() WHERE id = $1 AND status = 'running'`,
    [huntId, status, error ? error.slice(0, 500) : null],
  );
}

/**
 * Um passo da caçada (job "prospect.step"): UMA chamada ao Google (uma página de uma varredura),
 * grava os lugares novos e agenda o próximo passo. Assim os lugares aparecem aos poucos na tela.
 * Nunca lança: erro do Google encerra a varredura (ou a caçada, se for a chave) com o motivo.
 */
export async function huntStep(deps: Deps, p: { huntId: string; step: number }) {
  const db = deps.db;
  // 1) escolhe a próxima página e reserva a chamada no limite do dia
  const prep = await db.withPlatform(async (c) => {
    const h = (await c.query(`SELECT * FROM prospect_hunts WHERE id = $1 FOR UPDATE`, [p.huntId])).rows[0];
    if (!h || h.status !== 'running') return null;
    const s = (await c.query(
      `SELECT * FROM prospect_sweeps WHERE hunt_id = $1 AND status IN ('running', 'pending')
        ORDER BY (status = 'running') DESC, idx LIMIT 1 FOR UPDATE`,
      [p.huntId],
    )).rows[0];
    if (!s) { await finish(c, p.huntId, 'done'); return null; }
    let cred: Awaited<ReturnType<typeof loadProspectKey>>;
    try { cred = await loadProspectKey(c, h.tenant_id, deps.config.CHANNEL_SECRETS_KEY); } catch { cred = null; }
    if (!cred) { await finish(c, p.huntId, 'failed', 'A prospecção não está ativada para esta empresa. Fale com a Lever 360.'); return null; }
    if (!(await takeRequest(c, h.tenant_id, cred.dailyLimit))) {
      await finish(c, p.huntId, 'limit', 'Limite diário de buscas atingido. A caçada parou aqui; amanhã o limite renova.');
      return null;
    }
    await c.query(`UPDATE prospect_sweeps SET status = 'running', updated_at = now() WHERE id = $1`, [s.id]);
    await c.query(`UPDATE prospect_hunts SET requests = requests + 1 WHERE id = $1`, [p.huntId]);
    return { h, s, key: cred.key };
  });
  if (!prep) return;
  const { h, s, key } = prep;
  const rect: Rect = { south: s.south, west: s.west, north: s.north, east: s.east };

  let page: Awaited<ReturnType<PlacesProvider['searchText']>> | null = null;
  let err: ProviderError | null = null;
  try {
    page = await placesOf(deps).searchText(key, { query: h.query, rect, pageToken: s.next_token });
  } catch (e) {
    err = e instanceof ProviderError ? e : new ProviderError('Falha inesperada na busca');
  }

  // 2) grava o resultado e agenda o próximo passo
  await db.withPlatform(async (c) => {
    const cur = (await c.query(`SELECT status FROM prospect_hunts WHERE id = $1 FOR UPDATE`, [h.id])).rows[0];
    if (err) {
      const keyProblem = err.status === 400 || err.status === 401 || err.status === 403;
      await c.query(`UPDATE prospect_sweeps SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`, [s.id, err.message.slice(0, 500)]);
      await c.query(`UPDATE prospect_hunts SET sweeps_done = sweeps_done + 1 WHERE id = $1`, [h.id]);
      if (keyProblem) {
        await finish(c, h.id, 'failed', `O Google recusou a busca (${err.message}). Fale com a Lever 360 para conferir a chave.`);
        return;
      }
    } else if (page) {
      let fresh = 0;
      for (const pl of page.places) {
        const r = await c.query(
          `INSERT INTO prospect_places (tenant_id, hunt_id, sweep_idx, place_id, name, category, phone, website, address, bairro, lat, lon, rating, reviews, maps_url)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (hunt_id, place_id) DO NOTHING`,
          [h.tenant_id, h.id, s.idx, pl.placeId, pl.name, pl.category, pl.phone, pl.website, pl.address, pl.bairro ?? s.label ?? null,
            pl.lat, pl.lon, pl.rating, pl.reviews, pl.mapsUrl],
        );
        fresh += r.rowCount ?? 0;
      }
      const more = !!page.nextPageToken && s.pages + 1 < MAX_PAGES;
      await c.query(
        `UPDATE prospect_sweeps SET pages = pages + 1, found = found + $2, next_token = $3, status = $4, updated_at = now() WHERE id = $1`,
        [s.id, fresh, more ? page.nextPageToken : null, more ? 'running' : 'done'],
      );
      await c.query(
        `UPDATE prospect_hunts SET places_found = places_found + $2, sweeps_done = sweeps_done + $3 WHERE id = $1`,
        [h.id, fresh, more ? 0 : 1],
      );
      if (fresh) {
        await c.query(`UPDATE prospect_usage SET places = places + $2 WHERE tenant_id = $1 AND day = ${TODAY}`, [h.tenant_id, fresh]);
      }
    }
    if (cur?.status === 'running') await nextStep(c, h.tenant_id, h.id, p.step + 1);
  });
}
