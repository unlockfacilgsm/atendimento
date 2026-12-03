import { z } from 'zod';

// F-14: mensagens de validação padrão em português (as personalizadas continuam valendo).
// No navegador a CSP proíbe eval: sem isto o Zod tenta usar e o Firefox registra um erro em toda tela.
z.config({ ...z.locales.ptBR(), jitless: 'document' in globalThis });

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

// Configurações de atendimento (guardadas em tenants.settings.attendance).
export const attendanceSettingsSchema = z.object({
  defaultDepartmentId: z.string().uuid().nullable(),
  /** Prefixa as mensagens do atendente com o nome dele em negrito. */
  signature: z.boolean(),
  assignMessage: z.string().max(1000),
  transferMessage: z.string().max(1000),
  closingMessage: z.string().max(1000),
  /** Finaliza sozinha conversas sem mensagem há N horas (null = nunca). */
  autoCloseHours: z.number().int().min(1).max(720).nullable(),
  autoCloseMessage: z.string().max(1000),
  /** Avisa o cliente que a mensagem foi lida quando o atendente abre a conversa. */
  sendReadReceipts: z.boolean(),
  /** Feriados: nesses dias os horários de funcionamento contam como fechados. */
  holidays: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), name: z.string().trim().max(80) })).max(100).default([]),
});
export type AttendanceSettings = z.infer<typeof attendanceSettingsSchema>;

export const DEFAULT_ATTENDANCE: AttendanceSettings = {
  defaultDepartmentId: null,
  signature: true,
  assignMessage: '',
  transferMessage: 'Você foi transferido para {{departamento}}. Já vamos te atender.',
  closingMessage: '',
  autoCloseHours: null,
  autoCloseMessage: '',
  sendReadReceipts: true,
  holidays: [],
};
