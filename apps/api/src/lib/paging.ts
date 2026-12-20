import type { FastifyReply } from 'fastify';
import { z } from 'zod';

/**
 * Paginação das listas (leads, atividades, propostas). A resposta continua sendo a lista;
 * quando há mais itens, o cabeçalho X-Next-Offset diz de onde continuar. Assim a lista nunca
 * é cortada em silêncio e quem já consome a API não quebra.
 */
export const pageQuery = (max: number) => ({
  limit: z.coerce.number().int().min(1).max(max).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
});

/** Monta "LIMIT x OFFSET y" pedindo um item a mais para saber se há próxima página. */
export function pageSql(f: { limit?: number; offset?: number }, max: number) {
  const limit = f.limit ?? max;
  const offset = f.offset ?? 0;
  return { limit, offset, sql: `LIMIT ${limit + 1} OFFSET ${offset}` };
}

/** Corta o item extra e avisa no cabeçalho se há mais. */
export function pageRows<T>(reply: FastifyReply, rows: T[], p: { limit: number; offset: number }): T[] {
  if (rows.length > p.limit) {
    reply.header('x-next-offset', String(p.offset + p.limit));
    return rows.slice(0, p.limit);
  }
  return rows;
}
