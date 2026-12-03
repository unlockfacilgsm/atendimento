import { config } from '../config.js';

// Envio de e-mail centralizado.
//  - driver "resend": API HTTP do Resend (https://resend.com/docs/api-reference/emails/send-email).
//  - driver "log": desenvolvimento/testes. Nada sai da máquina: o e-mail vai para o log
//    (sem o código) e para uma caixa de saída em memória, visível em /api/dev/emails.
// A chave nunca vai para o frontend, para o Git nem para os logs.

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Categoria (tag no Resend e filtro na caixa de saída de dev). */
  kind: string;
  /** Evita e-mail duplicado se a mesma requisição for repetida (Resend guarda por 24 h). */
  idempotencyKey?: string;
}

export class EmailError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryable: boolean) { super(message); }
}

export interface OutboxItem { to: string; subject: string; text: string; kind: string; at: string }
const outbox: OutboxItem[] = [];
const OUTBOX_MAX = 200;

/** Só fora de produção: últimos e-mails "enviados" pelo driver de log. */
export function devOutbox(): OutboxItem[] { return config.isProd ? [] : outbox; }

export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  const u = user.length <= 2 ? `${user[0] ?? ''}*` : `${user.slice(0, 2)}${'*'.repeat(Math.min(6, user.length - 2))}`;
  const [d, ...rest] = domain.split('.');
  const dm = d ? `${d[0]}${'*'.repeat(Math.max(1, Math.min(5, d.length - 1)))}` : '';
  return `${u}@${[dm, ...rest].join('.')}`;
}

async function sendViaResend(msg: EmailMessage): Promise<string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.email.resendKey}`,
    'Content-Type': 'application/json',
    // O Resend recusa (403) requisições sem User-Agent.
    'User-Agent': 'jarvis/1.0',
  };
  if (msg.idempotencyKey) headers['Idempotency-Key'] = msg.idempotencyKey.slice(0, 256);
  let res: Response;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        from: config.email.from, to: [msg.to], subject: msg.subject, html: msg.html, text: msg.text,
        tags: [{ name: 'kind', value: msg.kind.replace(/[^a-zA-Z0-9_-]/g, '_') }],
      }),
    });
  } catch (err) {
    throw new EmailError(`Falha de rede ao enviar e-mail: ${(err as Error).message}`, null, true);
  }
  if (res.ok) {
    const body = await res.json().catch(() => ({})) as { id?: string };
    return body.id ?? '';
  }
  const body = await res.json().catch(() => ({})) as { message?: string; name?: string };
  // Mensagem do provedor fica só no log do servidor; nunca a chave.
  const detail = `${res.status} ${body.name ?? ''} ${body.message ?? ''}`.trim();
  throw new EmailError(`Resend recusou o envio: ${detail}`, res.status, res.status === 429 || res.status >= 500);
}

/** Envia (ou registra, em dev). Lança EmailError se o provedor recusar. */
export async function sendEmail(msg: EmailMessage): Promise<void> {
  if (config.email.driver === 'resend') {
    try {
      await sendViaResend(msg);
    } catch (err) {
      if (err instanceof EmailError && err.retryable) {
        await new Promise(r => setTimeout(r, 800));
        await sendViaResend(msg);
        return;
      }
      throw err;
    }
    return;
  }
  outbox.unshift({ to: msg.to, subject: msg.subject, text: msg.text, kind: msg.kind, at: new Date().toISOString() });
  if (outbox.length > OUTBOX_MAX) outbox.length = OUTBOX_MAX;
  if (!config.isTest) console.log(`[e-mail:dev] ${msg.kind} → ${maskEmail(msg.to)} · "${msg.subject}" (veja em /api/dev/emails)`);
}

// ------------------------------------------------------------------ modelos (PT-BR)

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

interface Block { title: string; intro: string; code?: string; button?: { label: string; url: string }; after?: string[]; brand?: string }

function layout(b: Block): { html: string; text: string } {
  const brand = esc(b.brand ?? config.appName);
  const codeHtml = b.code
    ? `<tr><td style="padding:8px 0 20px"><div style="display:inline-block;font:600 30px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:8px;color:#111827;background:#f3f4f6;border-radius:10px;padding:16px 20px">${esc(b.code)}</div></td></tr>`
    : '';
  const btnHtml = b.button
    ? `<tr><td style="padding:8px 0 20px"><a href="${esc(b.button.url)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;border-radius:10px;padding:12px 22px">${esc(b.button.label)}</a></td></tr>
       <tr><td style="font-size:12px;color:#6b7280;padding-bottom:16px;word-break:break-all">Se o botão não funcionar, copie este endereço no navegador:<br>${esc(b.button.url)}</td></tr>`
    : '';
  const after = (b.after ?? []).map(p => `<tr><td style="font-size:13px;line-height:1.55;color:#6b7280;padding-bottom:10px">${esc(p)}</td></tr>`).join('');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(b.title)}</title></head>
<body style="margin:0;padding:0;background:#f5f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:14px;padding:28px 24px">
<tr><td style="font-size:13px;font-weight:600;color:#4f46e5;padding-bottom:18px">${brand}</td></tr>
<tr><td style="font-size:20px;font-weight:600;color:#111827;padding-bottom:10px">${esc(b.title)}</td></tr>
<tr><td style="font-size:15px;line-height:1.55;color:#374151;padding-bottom:16px">${esc(b.intro)}</td></tr>
${codeHtml}${btnHtml}${after}
</table>
<p style="font-size:11px;color:#9ca3af;margin:16px 0 0">E-mail automático de ${brand}. Não responda.</p>
</td></tr></table></body></html>`;
  const text = [b.title, '', b.intro, b.code ? `\nCódigo: ${b.code}\n` : '', b.button ? `${b.button.label}: ${b.button.url}\n` : '', ...(b.after ?? [])]
    .filter(x => x !== '').join('\n');
  return { html, text };
}

const NOT_YOU = 'Se não foi você, ignore este e-mail. Ninguém da nossa equipe vai pedir este código.';

export const templates = {
  signupCode(code: string, ttlMin: number) {
    return { subject: `${code} é o seu código de confirmação`, kind: 'signup_code',
      ...layout({ title: 'Confirme seu e-mail', intro: `Use o código abaixo para concluir a criação da conta. Ele vale por ${ttlMin} minutos.`, code, after: [NOT_YOU] }) };
  },
  signupExisting(loginUrl: string) {
    return { subject: 'Tentativa de cadastro com o seu e-mail', kind: 'signup_existing',
      ...layout({ title: 'Você já tem uma conta', intro: 'Alguém tentou criar uma conta nova com este e-mail. Se foi você, basta entrar com sua senha. Se esqueceu a senha, use "Esqueci minha senha" na tela de entrada.', button: { label: 'Entrar', url: loginUrl }, after: ['Se não foi você, ignore este e-mail: nada foi alterado.'] }) };
  },
  loginCode(code: string, ttlMin: number, company: string, ip: string | null) {
    return { subject: `${code} é o seu código de acesso`, kind: 'login_code',
      ...layout({ title: 'Código de acesso', intro: `Para entrar em ${company}, digite o código abaixo. Ele vale por ${ttlMin} minutos.`, code,
        after: [ip ? `Pedido feito a partir do IP ${ip}.` : '', `Se não foi você, troque sua senha agora: alguém pode saber a sua senha atual.`].filter(Boolean) }) };
  },
  resetCode(code: string, ttlMin: number) {
    return { subject: `${code} é o seu código para redefinir a senha`, kind: 'reset_code',
      ...layout({ title: 'Redefinir senha', intro: `Recebemos um pedido para redefinir sua senha. Use o código abaixo; ele vale por ${ttlMin} minutos.`, code, after: [NOT_YOU, 'Sua senha atual continua valendo até você criar uma nova.'] }) };
  },
  invite(company: string, inviter: string, role: string, url: string, days: number) {
    return { subject: `${inviter} convidou você para ${company}`, kind: 'invite',
      ...layout({ title: `Convite para ${company}`, intro: `${inviter} convidou você para a equipe de ${company} como ${role}. Clique no botão para criar sua senha e entrar.`, button: { label: 'Aceitar convite', url }, after: [`O convite vale por ${days} dias e só pode ser usado uma vez.`, 'Se você não esperava este convite, ignore este e-mail.'] }) };
  },
  inviteCode(code: string, ttlMin: number, company: string) {
    return { subject: `${code} é o seu código de confirmação`, kind: 'invite_code',
      ...layout({ title: 'Confirme seu e-mail', intro: `Use o código abaixo para entrar na equipe de ${company}. Ele vale por ${ttlMin} minutos.`, code, after: [NOT_YOU] }) };
  },
  passwordChanged(when: string, ip: string | null) {
    return { subject: 'Sua senha foi alterada', kind: 'password_changed',
      ...layout({ title: 'Senha alterada', intro: `A senha da sua conta foi alterada em ${when}${ip ? ` (IP ${ip})` : ''}. Por segurança, os outros acessos abertos foram encerrados.`, after: ['Se não foi você, use "Esqueci minha senha" agora mesmo e avise o administrador da sua empresa.'] }) };
  },
  accountLocked(minutes: number) {
    return { subject: 'Alerta de segurança: muitas tentativas de acesso', kind: 'security_alert',
      ...layout({ title: 'Muitas tentativas de acesso', intro: `Houve muitas tentativas de entrar na sua conta com senha errada. Por segurança, novas tentativas foram pausadas por ${minutes} minutos.`, after: ['Se não foi você, recomendamos trocar sua senha. Se foi você, aguarde e tente de novo, ou use "Esqueci minha senha".'] }) };
  },
};
