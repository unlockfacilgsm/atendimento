// Variáveis de mensagens (respostas rápidas, mensagens automáticas, campanhas).
export const TEMPLATE_VARS = {
  nome: 'Nome do cliente',
  primeiro_nome: 'Primeiro nome do cliente',
  telefone: 'Telefone do cliente',
  atendente: 'Nome do atendente',
  departamento: 'Departamento',
  empresa: 'Nome da empresa',
  data: 'Data de hoje',
  hora: 'Hora atual',
  saudacao: 'Bom dia / Boa tarde / Boa noite',
} as const;
export type TemplateVar = keyof typeof TEMPLATE_VARS;
export type TemplateValues = Partial<Record<TemplateVar, string>> & Record<string, string | undefined>;

/** Troca {{variavel}} pelo valor. Variável desconhecida ou vazia some (não fica "{{x}}" para o cliente). */
export function renderTemplate(template: string, values: TemplateValues): string {
  return template.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (_m, key: string) => values[key.toLowerCase()] ?? '').replace(/[ \t]{2,}/g, ' ');
}

/** Valores de data/hora/saudação no fuso da empresa. */
export function timeValues(timezone: string, now = new Date()): Pick<TemplateValues, 'data' | 'hora' | 'saudacao'> {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', {
    timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).map(p => [p.type, p.value]));
  const h = Number(parts.hour) % 24;
  return {
    data: `${parts.day}/${parts.month}/${parts.year}`,
    hora: `${String(h).padStart(2, '0')}:${parts.minute}`,
    saudacao: h < 12 ? 'Bom dia' : h < 18 ? 'Boa tarde' : 'Boa noite',
  };
}

export function firstName(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] ?? '';
}

/** Horário de funcionamento: {"1":[["09:00","18:00"]], ...} (0 = domingo). Vazio = sempre aberto. */
export type BusinessHours = Partial<Record<'0' | '1' | '2' | '3' | '4' | '5' | '6', [string, string][]>>;

/** Data local (AAAA-MM-DD) no fuso da empresa. */
export function localDate(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Aberto agora? Em feriado (lista de datas AAAA-MM-DD) conta como fechado — se houver horário definido. */
export function isOpenAt(hours: BusinessHours | null | undefined, timezone: string, now = new Date(), holidays: string[] = []): boolean {
  if (!hours || Object.keys(hours).length === 0) return true;
  if (holidays.length && holidays.includes(localDate(timezone, now))) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).map(p => [p.type, p.value]));
  const day = String(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday)) as keyof BusinessHours;
  const minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return (hours[day] ?? []).some(([a, b]) => {
    const [ah, am] = a.split(':').map(Number);
    const [bh, bm] = b.split(':').map(Number);
    return minutes >= ah * 60 + am && minutes < bh * 60 + bm;
  });
}
