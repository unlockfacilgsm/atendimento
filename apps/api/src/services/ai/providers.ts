import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import { assertPublicUrl, safeFetch } from '../../lib/safe-fetch.js';

// Provedores de IA. Cada empresa usa a própria chave (cobrança direta com o provedor).
//  - gemini: Google AI Studio (tem camada gratuita);
//  - openai_compat: qualquer API no formato OpenAI (Groq — camada gratuita —, OpenRouter, OpenAI, Ollama local);
//  - anthropic: Claude, pelo SDK oficial;
//  - mock: "Teste" — respostas simuladas para desenvolvimento e testes. Recusado em produção.

export type ProviderType = 'gemini' | 'openai_compat' | 'anthropic' | 'mock';
export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ChatRequest {
  system: string;
  messages: ChatTurn[];
  model: string;
  temperature: number;
  maxTokens: number;
  /** Esquema JSON da resposta (todos os provedores pedem JSON; quem não suporta esquema recebe a instrução no prompt). */
  schema: Record<string, unknown>;
}
export interface ChatResult { text: string; inputTokens: number; outputTokens: number; model: string; refused?: boolean }
export interface ProviderConfig { type: ProviderType; apiKey: string | null; baseUrl: string | null }

export class ProviderError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export const PROVIDER_PRESETS: Record<ProviderType, { label: string; defaultModel: string; models: string[]; baseUrl?: string; needsKey: boolean }> = {
  gemini: { label: 'Google Gemini', defaultModel: 'gemini-2.5-flash', models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'], needsKey: true },
  openai_compat: { label: 'Compatível com OpenAI (Groq, OpenRouter, Ollama…)', defaultModel: 'llama-3.3-70b-versatile', models: [], baseUrl: 'https://api.groq.com/openai/v1', needsKey: false },
  anthropic: { label: 'Anthropic Claude', defaultModel: 'claude-opus-5-5', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], needsKey: true },
  mock: { label: 'Teste (respostas simuladas, sem IA real)', defaultModel: 'teste', models: ['teste'], needsKey: false },
};

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

async function httpJson(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<any> {
  let res: Awaited<ReturnType<typeof safeFetch>>;
  try {
    res = await safeFetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(config.aiTimeoutMs) });
  } catch (err) {
    throw new ProviderError(`Sem resposta do provedor: ${(err as Error).message}`, true);
  }
  const body = await res.text();
  let json: any = null;
  try { json = JSON.parse(body); } catch { /* corpo não-JSON */ }
  if (!res.ok) {
    const msg = json?.error?.message ?? json?.message ?? body.slice(0, 200);
    if (res.status === 401 || res.status === 403) throw new ProviderError(`Chave recusada pelo provedor (${res.status}): ${msg}`);
    throw new ProviderError(`Provedor respondeu ${res.status}: ${msg}`, res.status === 429 || res.status >= 500);
  }
  return json;
}

async function gemini(cfg: ProviderConfig, req: ChatRequest): Promise<ChatResult> {
  if (!cfg.apiKey) throw new ProviderError('Informe a chave do Google AI Studio.');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(req.model)}:generateContent`;
  const json = await httpJson(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: { temperature: req.temperature, maxOutputTokens: req.maxTokens, responseMimeType: 'application/json' },
    }),
  });
  const cand = json?.candidates?.[0];
  const text = (cand?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
  if (!text && (cand?.finishReason === 'SAFETY' || json?.promptFeedback?.blockReason)) {
    return { text: '', inputTokens: json?.usageMetadata?.promptTokenCount ?? 0, outputTokens: 0, model: req.model, refused: true };
  }
  return { text, inputTokens: json?.usageMetadata?.promptTokenCount ?? 0, outputTokens: json?.usageMetadata?.candidatesTokenCount ?? 0, model: req.model };
}

async function openaiCompat(cfg: ProviderConfig, req: ChatRequest): Promise<ChatResult> {
  const base = (cfg.baseUrl || PROVIDER_PRESETS.openai_compat.baseUrl!).replace(/\/+$/, '');
  await assertPublicUrl(base);
  const json = await httpJson(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    body: JSON.stringify({
      model: req.model,
      messages: [{ role: 'system', content: req.system }, ...req.messages],
      temperature: req.temperature,
      max_tokens: req.maxTokens,
      response_format: { type: 'json_object' },
    }),
  });
  const choice = json?.choices?.[0];
  return {
    text: choice?.message?.content ?? '',
    inputTokens: json?.usage?.prompt_tokens ?? 0,
    outputTokens: json?.usage?.completion_tokens ?? 0,
    model: json?.model ?? req.model,
    refused: choice?.finish_reason === 'content_filter',
  };
}

// Modelos Claude que aceitam o modo de reserva no servidor (se o modelo recusar, outro responde).
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

async function anthropic(cfg: ProviderConfig, req: ChatRequest): Promise<ChatResult> {
  if (!cfg.apiKey) throw new ProviderError('Informe a chave da Anthropic.');
  const client = new Anthropic({ apiKey: cfg.apiKey, timeout: config.aiTimeoutMs, maxRetries: 1 });
  try {
    // Modelos atuais não aceitam temperatura; o esforço baixo deixa a resposta de atendimento rápida.
    const response = await client.beta.messages.create({
      model: req.model,
      max_tokens: Math.max(req.maxTokens, 1024),
      system: req.system,
      messages: req.messages,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } },
      ...(FALLBACK_MODELS.has(req.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
    });
    const text = response.content.map(b => (b.type === 'text' ? b.text : '')).join('');
    return {
      text, model: response.model,
      inputTokens: response.usage.input_tokens + (response.usage.cache_read_input_tokens ?? 0) + (response.usage.cache_creation_input_tokens ?? 0),
      outputTokens: response.usage.output_tokens,
      refused: response.stop_reason === 'refusal',
    };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw new ProviderError(`Chave recusada pela Anthropic: ${err.message}`);
    if (err instanceof Anthropic.RateLimitError) throw new ProviderError('Limite de uso da Anthropic atingido. Tente mais tarde.', true);
    if (err instanceof Anthropic.BadRequestError || err instanceof Anthropic.NotFoundError) throw new ProviderError(`Anthropic recusou o pedido: ${err.message}`);
    if (err instanceof Anthropic.APIError) throw new ProviderError(`Erro da Anthropic: ${err.message}`, true);
    throw new ProviderError(`Sem resposta da Anthropic: ${(err as Error).message}`, true);
  }
}

/**
 * "Teste": não chama IA nenhuma. Responde de forma previsível para validar o fluxo
 * (base de conhecimento, transferência, limites) sem chave nem custo.
 */
async function mock(_cfg: ProviderConfig, req: ChatRequest): Promise<ChatResult> {
  if (!config.aiMockAllowed) throw new ProviderError('O provedor de teste não pode ser usado em produção.');
  const lastTurn = [...req.messages].reverse().find(m => m.role === 'user')?.content ?? '';
  const last = /<mensagem_do_cliente>\n([\s\S]*?)\n<\/mensagem_do_cliente>/.exec(lastTurn)?.[1] ?? lastTurn;
  const raw = /<conhecimento>\n([\s\S]*?)\n<\/conhecimento>/.exec(lastTurn)?.[1]?.trim();
  const knowledge = raw && !raw.startsWith('(nenhuma') ? raw : null;
  let out: { reply: string; action: string; reason: string };
  if (/erro-teste/i.test(last)) throw new ProviderError('Falha simulada do provedor de teste.');
  if (/atendente|humano|pessoa/i.test(last)) out = { reply: 'Vou te passar para um atendente.', action: 'transfer', reason: 'cliente pediu atendente' };
  else if (/tchau|encerrar/i.test(last)) out = { reply: 'Obrigado pelo contato!', action: 'close', reason: 'cliente encerrou' };
  else if (knowledge) out = { reply: `[teste] Encontrei isto: ${knowledge.split('\n').find(l => l.trim() && !l.startsWith('['))?.slice(0, 200) ?? knowledge.slice(0, 200)}`, action: 'none', reason: '' };
  else out = { reply: `[teste] Você disse: ${last.slice(0, 200)}`, action: 'none', reason: '' };
  const text = JSON.stringify(out);
  return { text, inputTokens: estimateTokens(req.system + req.messages.map(m => m.content).join('')), outputTokens: estimateTokens(text), model: 'teste' };
}

export async function chat(cfg: ProviderConfig, req: ChatRequest): Promise<ChatResult> {
  switch (cfg.type) {
    case 'gemini': return gemini(cfg, req);
    case 'openai_compat': return openaiCompat(cfg, req);
    case 'anthropic': return anthropic(cfg, req);
    case 'mock': return mock(cfg, req);
  }
}
