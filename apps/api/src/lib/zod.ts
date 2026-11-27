import { z } from 'zod';

/**
 * Versão "PATCH" de um esquema: todo campo vira opcional e SEM valor padrão.
 * No zod 4, `.partial()` mantém os `.default()` — um PATCH que não manda um campo o
 * receberia com o padrão (ex.: valor da oportunidade virava 0). Aqui o campo ausente fica ausente.
 */
export function patchSchema<T extends z.ZodObject>(schema: T): ReturnType<T['partial']> {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, value] of Object.entries(schema.shape)) {
    let t = value as z.ZodType;
    while (t instanceof z.ZodDefault || t instanceof z.ZodPrefault) t = (t as z.ZodDefault).unwrap() as z.ZodType;
    shape[key] = t.optional();
  }
  return z.object(shape) as unknown as ReturnType<T['partial']>;
}
