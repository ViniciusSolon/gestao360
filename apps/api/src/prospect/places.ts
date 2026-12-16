import { createHash } from 'node:crypto';
import { ProviderError } from '../messaging/providers.js';

/**
 * Caçadas: lugares pela API OFICIAL do Google (Places API "New", Text Search) e bairros pelo
 * OpenStreetMap (Overpass). Nada de raspar o Google Maps.
 * A chave do Google é de cada empresa (cadastrada pela plataforma) e vem de fora a cada chamada.
 */

export interface LatLon { lat: number; lon: number }
export interface Rect { south: number; west: number; north: number; east: number }
export interface City { name: string; lat: number; lon: number; viewport: Rect }
export interface Bairro { name: string; lat: number; lon: number }
export interface Place {
  placeId: string; name: string; category: string | null; phone: string | null; website: string | null;
  address: string | null; bairro: string | null; lat: number; lon: number; rating: number | null; reviews: number | null; mapsUrl: string | null;
}
export interface SearchPage { places: Place[]; nextPageToken: string | null }

export interface PlacesProvider {
  /** Acha a cidade (centro e contorno aproximado). 1 chamada ao Google. */
  geocodeCity(key: string, city: string): Promise<City | null>;
  /** Uma página (até 20) de lugares dentro do retângulo. 1 chamada ao Google. */
  searchText(key: string, o: { query: string; rect: Rect; pageToken?: string | null }): Promise<SearchPage>;
  /** Bairros da cidade no OpenStreetMap (gratuito; pode vir vazio). */
  bairros(city: City): Promise<Bairro[]>;
}

const PLACES = 'https://places.googleapis.com/v1/places:searchText';
const FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.location', 'places.nationalPhoneNumber',
  'places.internationalPhoneNumber', 'places.websiteUri', 'places.rating', 'places.userRatingCount', 'places.googleMapsUri',
  'places.primaryTypeDisplayName', 'places.addressComponents', 'nextPageToken',
].join(',');
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];

async function call(url: string, init: RequestInit, timeoutMs: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* resposta não-JSON */ }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    throw new ProviderError((e as Error).name === 'AbortError' ? 'O provedor não respondeu a tempo' : 'Falha de rede ao falar com o provedor');
  } finally {
    clearTimeout(timer);
  }
}

const googleError = (r: { status: number; json: any }) =>
  new ProviderError(`Google ${r.status}: ${String(r.json?.error?.message ?? 'erro').slice(0, 200)}`, r.status);

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

export function parsePlace(p: any): Place | null {
  const lat = Number(p?.location?.latitude);
  const lon = Number(p?.location?.longitude);
  const id = str(p?.id, 300);
  const name = str(p?.displayName?.text, 300);
  if (!id || !name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const comps: any[] = Array.isArray(p?.addressComponents) ? p.addressComponents : [];
  const bairro = comps.find((c) => Array.isArray(c?.types) && (c.types.includes('sublocality_level_1') || c.types.includes('sublocality')))?.longText;
  const rating = Number(p?.rating);
  const reviews = Number(p?.userRatingCount);
  return {
    placeId: id, name,
    category: str(p?.primaryTypeDisplayName?.text, 120),
    phone: str(p?.nationalPhoneNumber ?? p?.internationalPhoneNumber, 40),
    website: str(p?.websiteUri, 500),
    address: str(p?.formattedAddress, 500),
    bairro: str(bairro, 160),
    lat, lon,
    rating: Number.isFinite(rating) && rating >= 0 && rating <= 5 ? Math.round(rating * 10) / 10 : null,
    reviews: Number.isFinite(reviews) && reviews >= 0 ? Math.floor(reviews) : null,
    mapsUrl: str(p?.googleMapsUri, 500),
  };
}

export class LivePlaces implements PlacesProvider {
  async geocodeCity(key: string, city: string): Promise<City | null> {
    const r = await call(PLACES, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.viewport' },
      body: JSON.stringify({ textQuery: city, includedType: 'locality', languageCode: 'pt-BR', regionCode: 'BR', pageSize: 1 }),
    }, 15000);
    if (!r.ok) throw googleError(r);
    const p = r.json?.places?.[0];
    const lat = Number(p?.location?.latitude);
    const lon = Number(p?.location?.longitude);
    if (!p || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const v = p.viewport;
    const viewport: Rect = v?.low && v?.high
      ? { south: Number(v.low.latitude), west: Number(v.low.longitude), north: Number(v.high.latitude), east: Number(v.high.longitude) }
      : boxAround({ lat, lon }, 8);
    return { name: str(p.formattedAddress, 160) ?? str(p.displayName?.text, 160) ?? city, lat, lon, viewport };
  }

  async searchText(key: string, o: { query: string; rect: Rect; pageToken?: string | null }): Promise<SearchPage> {
    const r = await call(PLACES, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELDS },
      body: JSON.stringify({
        textQuery: o.query, languageCode: 'pt-BR', regionCode: 'BR', pageSize: 20,
        locationRestriction: { rectangle: { low: { latitude: o.rect.south, longitude: o.rect.west }, high: { latitude: o.rect.north, longitude: o.rect.east } } },
        ...(o.pageToken ? { pageToken: o.pageToken } : {}),
      }),
    }, 20000);
    if (!r.ok) throw googleError(r);
    const places = (Array.isArray(r.json?.places) ? r.json.places : []).map(parsePlace).filter(Boolean) as Place[];
    return { places, nextPageToken: str(r.json?.nextPageToken, 2000) };
  }

  async bairros(city: City): Promise<Bairro[]> {
    const v = city.viewport;
    const q = `[out:json][timeout:40];node["place"~"^(suburb|neighbourhood|quarter)$"]["name"](${v.south},${v.west},${v.north},${v.east});out 600;`;
    for (const url of OVERPASS) {
      try {
        const r = await call(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Lever360/1.0' }, body: `data=${encodeURIComponent(q)}` }, 45000);
        if (!r.ok || !Array.isArray(r.json?.elements)) continue;
        return pickBairros(r.json.elements);
      } catch { /* tenta o próximo servidor */ }
    }
    return [];
  }
}

/** Prefere "suburb" (bairro oficial); completa com "neighbourhood" se houver poucos. Sem nomes repetidos. */
export function pickBairros(els: any[]): Bairro[] {
  const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const items = els
    .map((e) => ({ name: str(e?.tags?.name, 160), lat: Number(e?.lat), lon: Number(e?.lon), kind: String(e?.tags?.place ?? '') }))
    .filter((e) => e.name && Number.isFinite(e.lat) && Number.isFinite(e.lon)) as (Bairro & { kind: string })[];
  const suburbs = items.filter((e) => e.kind === 'suburb');
  const chosen = suburbs.length >= 5 ? suburbs : items;
  const seen = new Set<string>();
  const out: Bairro[] = [];
  for (const e of chosen.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))) {
    const k = norm(e.name);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ name: e.name, lat: e.lat, lon: e.lon });
  }
  return out;
}

/** Retângulo de `km` de lado em volta de um ponto. */
export function boxAround(c: LatLon, km: number): Rect {
  const dLat = km / 2 / 111.32;
  const dLon = km / 2 / (111.32 * Math.max(0.2, Math.cos((c.lat * Math.PI) / 180)));
  return { south: c.lat - dLat, west: c.lon - dLon, north: c.lat + dLat, east: c.lon + dLon };
}

/** Cidade sem bairros no OpenStreetMap: divide em zonas (~cellKm de lado), no máximo `max`. */
export function gridZones(v: Rect, cellKm = 2.5, max = 60): Bairro[] {
  const midLat = (v.south + v.north) / 2;
  const hKm = (v.north - v.south) * 111.32;
  const wKm = (v.east - v.west) * 111.32 * Math.cos((midLat * Math.PI) / 180);
  let size = cellKm;
  while (Math.ceil(hKm / size) * Math.ceil(wKm / size) > max) size *= 1.25;
  const rows = Math.max(1, Math.ceil(hKm / size));
  const cols = Math.max(1, Math.ceil(wKm / size));
  const out: Bairro[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push({
        name: `Zona ${out.length + 1}`,
        lat: v.south + ((r + 0.5) * (v.north - v.south)) / rows,
        lon: v.west + ((c + 0.5) * (v.east - v.west)) / cols,
      });
    }
  }
  return out;
}

/**
 * Simulado (testes e MESSAGING_MODE=fake): gera lugares estáveis dentro do retângulo,
 * 2 páginas por busca. Chave com "invalida" → erro 403 como o Google.
 */
export class FakePlaces implements PlacesProvider {
  calls: { kind: 'geocode' | 'search'; key: string; query?: string; rect?: Rect; pageToken?: string | null }[] = [];
  perPage = 20;
  pages = 2;
  /** Atraso por busca (só para ver o radar em desenvolvimento) */
  constructor(public delayMs = 0) {}

  private check(key: string) {
    if (key.includes('invalida')) throw new ProviderError('Google 403: API key not valid', 403);
  }

  async geocodeCity(key: string, city: string): Promise<City | null> {
    this.calls.push({ kind: 'geocode', key });
    this.check(key);
    if (/inexistente/i.test(city)) return null;
    const lat = -30.0346;
    const lon = -51.2177;
    return { name: `${city.trim()}, Brasil`, lat, lon, viewport: boxAround({ lat, lon }, 10) };
  }

  async searchText(key: string, o: { query: string; rect: Rect; pageToken?: string | null }): Promise<SearchPage> {
    this.calls.push({ kind: 'search', key, query: o.query, rect: o.rect, pageToken: o.pageToken ?? null });
    this.check(key);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const page = o.pageToken ? Number(o.pageToken.replace('p', '')) : 0;
    const seed = `${o.query}|${o.rect.south.toFixed(4)}|${o.rect.west.toFixed(4)}`;
    const places: Place[] = [];
    for (let i = 0; i < this.perPage; i++) {
      const h = createHash('sha256').update(`${seed}|${page}|${i}`).digest();
      const fy = h[0] / 255;
      const fx = h[1] / 255;
      places.push({
        placeId: `fake_${h.toString('hex').slice(0, 16)}`,
        name: `${o.query} ${String.fromCharCode(65 + (h[2] % 26))}${h[3] % 100}`,
        category: o.query, phone: h[4] % 3 ? `(51) 9${String(1000 + (h[5] % 9000))}-${String(1000 + (h[6] % 9000))}` : null,
        website: h[7] % 2 ? `https://exemplo-${h[8]}.com.br` : null,
        address: `Rua Teste, ${h[9]}`, bairro: null,
        lat: o.rect.south + fy * (o.rect.north - o.rect.south), lon: o.rect.west + fx * (o.rect.east - o.rect.west),
        rating: 3 + (h[10] % 21) / 10, reviews: h[11], mapsUrl: `https://maps.google.com/?cid=${h.readUInt32BE(12)}`,
      });
    }
    return { places, nextPageToken: page + 1 < this.pages ? `p${page + 1}` : null };
  }

  async bairros(city: City): Promise<Bairro[]> {
    if (/sem bairros/i.test(city.name)) return [];
    return ['Centro', 'Moinhos de Vento', 'Petrópolis', 'Menino Deus'].map((name, i) => ({ name, lat: city.lat + (i - 1.5) * 0.01, lon: city.lon + (i % 2 ? 0.01 : -0.01) }));
  }
}
