import type { FastifyReply } from 'fastify';
import { z } from 'zod';

/** Error carrying an HTTP status + machine readable code, rendered by the global error handler. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function notFound(reply: FastifyReply, message = '资源不存在'): FastifyReply {
  return reply.code(404).send({ error: 'not_found', message });
}

/** Parse a positive integer route parameter; null when invalid. */
export function parseIdParam(value: string | undefined): number | null {
  if (!value) return null;
  if (!/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export interface PaginationQuery {
  limit: number;
  offset: number;
}
