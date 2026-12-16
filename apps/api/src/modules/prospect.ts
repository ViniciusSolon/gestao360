import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { ProviderError } from '../messaging/providers.js';
import { guard, idParam, params } from './common.js';
import { insertLead, leadBody } from './leads.js';
import { boxAround, gridZones, type City, type Rect } from '../prospect/places.js';
import { loadProspectKey, MAX_RUNNING, MAX_SWEEPS, placesOf, startHunt, takeRequest, usedToday } from '../prospect/hunt.js';

/**
 * Caçadas ao vivo (prospecção): busca negócios locais no Google (API oficial Places), mostra no
 * mapa enquanto chegam e permite varrer bairro a bairro (cada busca do Google para em 60 lugares).
 * Cada chamada ao Google custa: só gerente ou acima caça, e há um limite diário por empresa
 * (definido pela plataforma, que também cadastra a chave).
 */

const lat = z.number().min(-90).max(90);
const lon = z.number().min(-180).max(180);
const rect = z.object({ south: lat, west: lon, north: lat, east: lon })
  .refine((r) => r.north > r.south && r.east > r.west, 'Retângulo inválido')
  // uma cidade cabe folgada em ~1,5° (≈ 160 km); maior que isso é erro ou abuso
  .refine((r) => r.north - r.south <= 1.5 && r.east - r.west <= 1.5, 'Área grande demais');
const areasBody = z.object({ city: z.string().trim().min(2).max(120) });
const huntBody = z.object({
  query: z.string().trim().min(2).max(120),
  city: z.object({ name: z.string().trim().min(2).max(160), lat, lon, viewport: rect }),
  mode: z.enum(['cidade', 'bairros']),
  bairros: z.array(z.object({ name: z.string().trim().min(1).max(160), lat, lon })).max(MAX_SWEEPS).default([]),
});
const pollQuery = z.object({ after: z.coerce.number().int().min(0).default(0) });

/** Lado do quadrado de busca de cada bairro (km). Bairros vizinhos se sobrepõem; repetidos são ignorados. */
const BAIRRO_KM = 2.4;

const cityKey = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);

async function settingsOf(c: Client) {
  const s = (await c.query('SELECT enabled, (secret_enc IS NOT NULL) AS has_key, daily_limit FROM prospect_settings')).rows[0];
  return { enabled: !!s?.enabled && !!s?.has_key, dailyLimit: Number(s?.daily_limit ?? 0) };
}

const PLACE_COLS = `id, sweep_idx, name, category, phone, website, address, bairro, lat, lon, rating::float AS rating, reviews, maps_url, lead_id, created_at`;

export async function prospectRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const mgr = { preHandler: guard(deps, 'manager') };

  async function credOrThrow(c: Client, a: TenantAuth) {
    let cred: Awaited<ReturnType<typeof loadProspectKey>> = null;
    try { cred = await loadProspectKey(c, a.tenantId, deps.config.CHANNEL_SECRETS_KEY); } catch { cred = null; }
    if (!cred) throw unprocessable('A prospecção ainda não foi ativada para a sua empresa. Fale com a Lever 360.', 'prospect_disabled');
    return cred;
  }

  /** Está ligado? Quanto do limite de hoje já foi usado? */
  app.get('/prospect/status', mgr, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const s = await settingsOf(c);
      return { ...s, usedToday: await usedToday(c, a.tenantId) };
    });
  });

  /**
   * Cidade (1 chamada ao Google) + bairros dela (OpenStreetMap, gratuito, guardado em cache).
   * Cidade sem bairros mapeados: divide em zonas de ~2,5 km.
   */
  app.post('/prospect/areas', mgr, async (req) => {
    const a = authOf(req);
    const b = areasBody.parse(req.body);
    const prov = placesOf(deps);
    const key = await db.withAuth(a, async (c) => {
      const cred = await credOrThrow(c, a);
      if (!(await takeRequest(c, a.tenantId, cred.dailyLimit))) throw unprocessable('Limite diário de buscas atingido. Amanhã ele renova.', 'prospect_limit');
      return cred.key;
    });
    let city: City | null;
    try {
      city = await prov.geocodeCity(key, b.city);
    } catch (e) {
      throw unprocessable(e instanceof ProviderError ? `O Google recusou a busca da cidade (${e.message})` : 'Falha ao buscar a cidade', 'prospect_provider');
    }
    if (!city) throw notFound('Cidade não encontrada. Tente "Cidade, UF".');
    const ck = cityKey(city.name);
    const cached = await db.withAuth(a, async (c) =>
      (await c.query(`SELECT items FROM geo_bairros_cache WHERE city_key = $1 AND fetched_at > now() - interval '30 days'`, [ck])).rows[0]?.items);
    let bairros = Array.isArray(cached) ? cached : null;
    let source: 'osm' | 'zonas' = 'osm';
    if (!bairros) {
      bairros = (await prov.bairros(city).catch(() => [])).slice(0, 400);
      if (bairros.length) {
        await db.withAuth(a, (c) => c.query(
          `INSERT INTO geo_bairros_cache (city_key, items) VALUES ($1, $2) ON CONFLICT (city_key) DO UPDATE SET items = EXCLUDED.items, fetched_at = now()`,
          [ck, JSON.stringify(bairros)],
        ));
      }
    }
    if (!bairros.length) { bairros = gridZones(city.viewport); source = 'zonas'; }
    return { city, bairros, source };
  });

  /** Começa a caçada: cria as varreduras e põe o primeiro passo na fila do worker. */
  app.post('/prospect/hunts', mgr, async (req, reply) => {
    const a = authOf(req);
    const b = huntBody.parse(req.body);
    if (b.mode === 'bairros' && !b.bairros.length) throw unprocessable('Escolha pelo menos um bairro', 'no_bairros');
    const sweeps: { label: string | null; r: Rect }[] = b.mode === 'cidade'
      ? [{ label: null, r: b.city.viewport }]
      : b.bairros.map((x) => ({ label: x.name, r: boxAround(x, BAIRRO_KM) }));
    const hunt = await db.withAuth(a, async (c) => {
      await credOrThrow(c, a);
      const running = Number((await c.query(`SELECT count(*) AS n FROM prospect_hunts WHERE status = 'running'`)).rows[0].n);
      if (running >= MAX_RUNNING) throw conflict(`Já há ${running} caçadas rodando. Espere uma terminar ou pare uma delas.`, 'too_many_hunts');
      const h = (await c.query(
        `INSERT INTO prospect_hunts (tenant_id, created_by, query, city, center_lat, center_lon, mode, sweeps_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [a.tenantId, a.userId, b.query, b.city.name, b.city.lat, b.city.lon, b.mode, sweeps.length],
      )).rows[0];
      for (const [i, s] of sweeps.entries()) {
        await c.query(
          `INSERT INTO prospect_sweeps (tenant_id, hunt_id, idx, label, south, west, north, east) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [a.tenantId, h.id, i, s.label, s.r.south, s.r.west, s.r.north, s.r.east],
        );
      }
      await startHunt(c, a.tenantId, h.id);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'prospect.hunt_started', targetType: 'prospect_hunt', targetId: h.id,
        metadata: { query: b.query, city: b.city.name, mode: b.mode, sweeps: sweeps.length }, ip: req.ip });
      return h;
    });
    return reply.status(201).send(hunt);
  });

  app.get('/prospect/hunts', mgr, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => (await c.query(
      `SELECT h.id, h.query, h.city, h.mode, h.status, h.sweeps_total, h.sweeps_done, h.places_found, h.requests, h.created_at, h.finished_at, u.name AS created_by_name
         FROM prospect_hunts h LEFT JOIN users u ON u.id = h.created_by ORDER BY h.created_at DESC LIMIT 30`,
    )).rows);
  });

  /** Acompanhamento ao vivo: estado + varreduras + lugares novos (id > after). */
  app.get('/prospect/hunts/:id', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { after } = pollQuery.parse(req.query);
    return db.withAuth(a, async (c) => {
      const hunt = (await c.query(`SELECT * FROM prospect_hunts WHERE id = $1`, [id])).rows[0];
      if (!hunt) throw notFound('Caçada não encontrada');
      const [sweeps, places] = await Promise.all([
        c.query(`SELECT idx, label, south, west, north, east, status, pages, found, error FROM prospect_sweeps WHERE hunt_id = $1 ORDER BY idx`, [id]),
        c.query(`SELECT ${PLACE_COLS} FROM prospect_places WHERE hunt_id = $1 AND id > $2 ORDER BY id LIMIT 500`, [id, after]),
      ]);
      return { hunt, sweeps: sweeps.rows, places: places.rows.map((p) => ({ ...p, id: Number(p.id) })) };
    });
  });

  app.post('/prospect/hunts/:id/cancel', mgr, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const r = await c.query(`UPDATE prospect_hunts SET status = 'canceled', finished_at = now() WHERE id = $1 AND status = 'running' RETURNING id`, [id]);
      if (!r.rowCount) {
        if (!(await c.query('SELECT 1 FROM prospect_hunts WHERE id = $1', [id])).rowCount) throw notFound('Caçada não encontrada');
      }
      return { ok: true };
    });
  });

  /** Lugar vira lead (dono: quem clicou). Um lugar vira lead uma vez só. */
  app.post('/prospect/places/:id/lead', mgr, async (req, reply) => {
    const a = authOf(req);
    const id = z.coerce.number().int().positive().parse((req.params as any)?.id);
    const lead = await db.withAuth(a, async (c) => {
      const p = (await c.query(
        `SELECT p.*, h.query, h.city FROM prospect_places p JOIN prospect_hunts h ON h.id = p.hunt_id WHERE p.id = $1 FOR UPDATE OF p`, [id],
      )).rows[0];
      if (!p) throw notFound('Lugar não encontrado');
      if (p.lead_id) throw conflict('Este lugar já virou lead', 'already_lead');
      const digits = normalizeBrPhone(p.phone);
      const notes = [p.category, p.address, p.website, p.rating != null ? `Google: nota ${p.rating} (${p.reviews ?? 0} avaliações)` : null, p.maps_url]
        .filter(Boolean).join('\n').slice(0, 2000);
      const l = await insertLead(c, a, leadBody.parse({
        name: p.name.slice(0, 160), company: p.name.slice(0, 160), phone: digits ?? (p.phone ? String(p.phone).slice(0, 40) : null),
        channel: 'outro', campaign: `Caçada: ${p.query}`.slice(0, 120), notes, ownerId: a.userId,
      }));
      await c.query('UPDATE prospect_places SET lead_id = $2 WHERE id = $1', [id, l.id]);
      return l;
    });
    return reply.status(201).send(lead);
  });
}
