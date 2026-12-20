/**
 * Modelo da proposta: identidade visual da empresa no PDF (migration 048).
 * Todos da empresa leem (todo vendedor gera PDF); só o administrador muda.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { badRequest, notFound } from '../lib/errors.js';
import { isValidCnpj } from '../lib/cnpj.js';
import { guard } from './common.js';
import { sniffImage } from './products.js';
import {
  brandingFromRow, DEFAULT_OPTIONS, FONTS, renderProposalPdf, sampleProposal, TEMPLATES, type Branding, type ProposalPdfData,
} from '../proposals/pdf.js';

export const MAX_LOGO_BYTES = 1024 * 1024;

const text = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));
const color = z.string().trim().toLowerCase().regex(/^#[0-9a-f]{6}$/, 'Cor inválida (use #rrggbb)');

const companySchema = z.object({
  legalName: text(160),
  cnpj: z.string().trim().max(20).optional().transform((v) => (v ? v.replace(/\D/g, '') : undefined))
    .refine((v) => !v || isValidCnpj(v), 'CNPJ inválido'),
  ie: text(30),
  address: text(240),
  phone: text(40),
  email: z.string().trim().toLowerCase().max(200).optional().transform((v) => (v ? v : undefined))
    .refine((v) => !v || z.string().email().safeParse(v).success, 'E-mail inválido'),
  site: text(200),
  slogan: text(120),
  headline: text(120),
  footer: text(600),
}).strict();

const optionsSchema = z.object({
  showImages: z.boolean(), showSku: z.boolean(), showNcm: z.boolean(),
  showTaxes: z.boolean(), showSeller: z.boolean(), showDiscount: z.boolean(),
}).partial().strict();

export const brandingBody = z.object({
  template: z.enum(TEMPLATES),
  primaryColor: color,
  accentColor: color,
  font: z.enum(FONTS),
  company: companySchema,
  options: optionsSchema,
}).strict();

const stripUndefined = <T extends object>(o: T) => JSON.parse(JSON.stringify(o)) as T;

/** Modelo da empresa logada (com logo), para gerar o PDF dentro de uma rota autenticada. */
export async function loadBranding(c: Client, tenantName: string): Promise<Branding> {
  const row = (await c.query('SELECT * FROM proposal_branding')).rows[0];
  return brandingFromRow(row, tenantName);
}

/** Dados completos da proposta para o PDF (vendedor, código/NCM e fotos PNG/JPEG dos produtos). */
export async function loadProposalPdfData(c: Client, proposal: any): Promise<ProposalPdfData> {
  const lead = (await c.query('SELECT name, company, cnpj, email, phone FROM leads WHERE id = $1', [proposal.lead_id])).rows[0];
  const seller = (await c.query('SELECT name, email FROM users WHERE id = $1', [proposal.owner_id])).rows[0] ?? null;
  const items = (await c.query(
    `SELECT i.*, pr.sku, pr.ncm FROM proposal_items i LEFT JOIN products pr ON pr.id = i.product_id
      WHERE i.proposal_id = $1 ORDER BY i.position`, [proposal.id],
  )).rows;
  const ids = [...new Set(items.map((i) => i.product_id).filter(Boolean))];
  const images = new Map<string, Buffer>();
  if (ids.length) {
    const r = await c.query(
      `SELECT product_id, content FROM product_images WHERE product_id = ANY($1::uuid[]) AND mime IN ('image/png', 'image/jpeg')`, [ids],
    );
    for (const row of r.rows) images.set(row.product_id, row.content);
  }
  return { proposal, lead, seller, items, images };
}

function view(b: Branding, row: any) {
  return {
    template: b.template, primaryColor: b.primaryColor, accentColor: b.accentColor, font: b.font,
    hasLogo: !!b.logo, company: b.company, options: b.options, updatedAt: row?.updated_at ?? null,
  };
}

export async function proposalBrandingRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/proposal-branding', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const row = (await c.query('SELECT * FROM proposal_branding')).rows[0];
      return view(brandingFromRow(row, a.tenantName), row);
    });
  });

  app.put('/proposal-branding', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const b = brandingBody.parse(req.body);
    const company = stripUndefined(b.company);
    const options = { ...DEFAULT_OPTIONS, ...stripUndefined(b.options) };
    return db.withAuth(a, async (c) => {
      const row = (await c.query(
        `INSERT INTO proposal_branding (tenant_id, template, primary_color, accent_color, font, company, options, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (tenant_id) DO UPDATE SET template = EXCLUDED.template, primary_color = EXCLUDED.primary_color,
           accent_color = EXCLUDED.accent_color, font = EXCLUDED.font, company = EXCLUDED.company, options = EXCLUDED.options,
           updated_by = EXCLUDED.updated_by, updated_at = now()
         RETURNING *`,
        [a.tenantId, b.template, b.primaryColor, b.accentColor, b.font, JSON.stringify(company), JSON.stringify(options), a.userId],
      )).rows[0];
      return view(brandingFromRow(row, a.tenantName), row);
    });
  });

  app.get('/proposal-branding/logo', { preHandler: guard(deps) }, async (req, reply) => {
    const a = authOf(req);
    const row = await db.withAuth(a, async (c) => (await c.query('SELECT logo_mime, logo FROM proposal_branding WHERE logo IS NOT NULL')).rows[0]);
    if (!row) throw notFound('Sem logo');
    return reply
      .header('Content-Type', row.logo_mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'")
      .header('Cache-Control', 'private, no-cache')
      .send(row.logo);
  });

  await app.register(async (img) => {
    // Corpo cru da imagem (até 1 MB); o tipo real é conferido pelos bytes
    img.addContentTypeParser(/^image\//, { parseAs: 'buffer', bodyLimit: MAX_LOGO_BYTES }, (_req, body, done) => done(null, body));

    img.put('/proposal-branding/logo', { preHandler: guard(deps, 'admin'), bodyLimit: MAX_LOGO_BYTES }, async (req) => {
      const a = authOf(req);
      const body = req.body;
      if (!Buffer.isBuffer(body) || !body.length) throw badRequest('Envie a imagem do logo (PNG ou JPEG)');
      const mime = sniffImage(body);
      if (mime !== 'image/png' && mime !== 'image/jpeg') throw badRequest('Formato não aceito. Use PNG ou JPEG.', 'invalid_logo');
      return db.withAuth(a, async (c) => {
        await c.query(
          `INSERT INTO proposal_branding (tenant_id, logo_mime, logo, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (tenant_id) DO UPDATE SET logo_mime = EXCLUDED.logo_mime, logo = EXCLUDED.logo, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [a.tenantId, mime, body, a.userId],
        );
        return { ok: true, hasLogo: true };
      });
    });
  });

  app.delete('/proposal-branding/logo', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      await c.query(`UPDATE proposal_branding SET logo = NULL, logo_mime = NULL, updated_by = $1, updated_at = now()`, [a.userId]);
      return { ok: true, hasLogo: false };
    });
  });

  /**
   * Pré-visualização: PDF de exemplo com o que está na tela (ainda não salvo) + o logo salvo.
   * Não grava nada.
   */
  app.post('/proposal-branding/preview', { preHandler: guard(deps, 'admin') }, async (req, reply) => {
    const a = authOf(req);
    const b = brandingBody.parse(req.body);
    const saved = await db.withAuth(a, (c) => loadBranding(c, a.tenantName));
    const company = stripUndefined(b.company);
    if (!company.legalName) company.legalName = a.tenantName;
    const branding: Branding = {
      template: b.template, primaryColor: b.primaryColor, accentColor: b.accentColor, font: b.font,
      logo: saved.logo, company, options: { ...DEFAULT_OPTIONS, ...stripUndefined(b.options) },
    };
    const pdf = await renderProposalPdf(sampleProposal(), branding);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', 'inline; filename="modelo-proposta.pdf"')
      .header('Cache-Control', 'private, no-store')
      .send(pdf);
  });
}
