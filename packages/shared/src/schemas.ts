import { z } from 'zod';

export const emailSchema = z.string().trim().toLowerCase().email('E-mail inválido').max(200);
export const passwordSchema = z.string()
  .min(10, 'A senha precisa ter pelo menos 10 caracteres')
  .max(200)
  .refine(p => /[a-zA-Z]/.test(p) && /\d/.test(p), 'Use letras e números na senha');

export const signupSchema = z.object({
  companyName: z.string().trim().min(2, 'Nome da empresa muito curto').max(120),
  name: z.string().trim().min(2, 'Nome muito curto').max(120),
  email: emailSchema,
  password: passwordSchema,
  planKey: z.string().trim().min(1).max(60),
});
export type SignupInput = z.infer<typeof signupSchema>;

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
  tenantId: z.string().uuid().optional(),
  totp: z.string().regex(/^\d{6}$/).optional(),
});

export const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Cor inválida');

export const tenantSettingsSchema = z.object({
  platformName: z.string().trim().max(80),
  primaryColor: hexColor,
  theme: z.enum(['system', 'light', 'dark']),
  language: z.enum(['pt-BR', 'en', 'es']),
  timezone: z.string().min(1).max(64),
  dateFormat: z.enum(['dd/MM/yyyy', 'MM/dd/yyyy', 'yyyy-MM-dd']),
  timeFormat: z.enum(['24h', '12h']),
});
export type TenantSettings = z.infer<typeof tenantSettingsSchema>;

export const DEFAULT_TENANT_SETTINGS: TenantSettings = {
  platformName: '',
  primaryColor: '#4f46e5',
  theme: 'system',
  language: 'pt-BR',
  timezone: 'America/Sao_Paulo',
  dateFormat: 'dd/MM/yyyy',
  timeFormat: '24h',
};
