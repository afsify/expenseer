import type { ZodType } from 'zod';
import { flattenError } from 'zod';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: Record<string, string[]>;

  constructor(status: number, code: string, message: string, fields?: Record<string, string[]>) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

export function check<T>(schema: ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const fields = flattenError(parsed.error).fieldErrors as Record<string, string[]>;
  throw new HttpError(400, 'invalid_input', parsed.error.issues[0]?.message ?? 'Check the submitted fields.', fields);
}

export function missing(resource: string): never {
  throw new HttpError(404, 'not_found', resource + ' was not found.');
}

export function conflict(code: string, message: string): never {
  throw new HttpError(409, code, message);
}