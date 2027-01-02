import type { MultipartFields } from '@fastify/multipart';

/** The text fields of a multipart request, by name. */
export function textFields(fields: MultipartFields): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([name, part]) =>
      part && 'value' in part ? [[name, part.value]] : []
    )
  );
}
