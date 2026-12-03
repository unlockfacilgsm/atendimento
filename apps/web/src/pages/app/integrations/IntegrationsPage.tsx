import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, KeyRound, Pencil, Plus, RefreshCw, RotateCcw, Send, Trash2, Webhook } from 'lucide-react';
import { API_SCOPES, WEBHOOK_EVENTS, type ApiScope, type WebhookEvent } from '@jarvis/shared';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import {
  Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, SecretReveal, Select, Switch, Tabs, cx, useToast,
} from '../../../components/ui';

interface Token { id: string; name: string; prefix: string; scopes: ApiScope[]; lastUsedAt: string | null; lastUsedIp: string | null; expiresAt: string | null; revokedAt: string | null; createdByName: string | null; createdAt: string }
interface Hook { id: string; name: string; url: string; events: WebhookEvent[]; active: boolean; failureStreak: number; disabledReason: string | null; stats?: { ok24h: number; failed24h: number; pending: number } }
interface Delivery { id: number; eventId: string; event: string; status: 'pending' | 'success' | 'failed'; attempts: number; nextAttemptAt: string | null; responseStatus: number | null; responseBody: string | null; error: string | null; durationMs: number | null; createdAt: string; payload: unknown }

const dt = (s: string | null) => (s ? new Date(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '—');

export function IntegrationsPage() {
  const { me } = useAuth();
  const [tab, setTab] = useState<'tokens' | 'webhooks'>('tokens');
  const enabled = !!me?.plan?.features?.api;
  return (
    <div className="animate-in">
      <PageHeader title="Integrações" description="Conecte seu sistema (loja, ERP, site) pela API e receba os acontecimentos em tempo real por webhooks."
        actions={<Button variant="secondary" icon={<BookOpen className="size-4" />} onClick={() => window.open('/api/v1/docs', '_blank', 'noopener')}>Documentação da API</Button>} />
      {!enabled ? (
        <Card className="p-5 text-sm text-muted">API e webhooks fazem parte dos planos Profissional e Empresarial.</Card>
      ) : (<>
        <div className="mb-4"><Tabs value={tab} onChange={setTab} items={[{ value: 'tokens', label: 'Tokens da API', icon: <KeyRound className="size-4" /> }, { value: 'webhooks', label: 'Webhooks', icon: <Webhook className="size-4" /> }]} /></div>
        {tab === 'tokens' ? <TokensTab /> : <WebhooksTab />}
      </>)}
    </div>
  );
}

// ================================================================ tokens
function TokensTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['api-tokens'], queryFn: () => api.get<{ tokens: Token[] }>('/api/integrations/tokens') });
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<Token | null>(null);
  const revoke = useMutation({
    mutationFn: (t: Token) => api.post(`/api/integrations/tokens/${t.id}/revoke`),
    onSuccess: () => { setRevoking(null); void qc.invalidateQueries({ queryKey: ['api-tokens'] }); toast('success', 'Token revogado. Sistemas que usavam este token param na hora.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} />;
  return (
    <>
      <div className="mb-3 flex justify-end"><Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Novo token</Button></div>
      {q.data!.tokens.length === 0 ? <Card><EmptyState icon={<KeyRound className="size-5" />} title="Nenhum token" description="Crie um token para cada sistema que vai usar a API, só com as permissões que ele precisa." /></Card> : (
        <Card>
          <div className="divide-y divide-border">
            {q.data!.tokens.map(t => (
              <div key={t.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', t.revokedAt && 'opacity-60')}>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-text">{t.name} <code className="ml-1 text-[12px] text-muted">{t.prefix}…</code></p>
                  <p className="text-[12px] text-muted">{t.scopes.join(', ')}</p>
                  <p className="text-[12px] text-muted">Criado {dt(t.createdAt)}{t.createdByName ? ` por ${t.createdByName}` : ''} · Último uso: {t.lastUsedAt ? `${dt(t.lastUsedAt)} (${t.lastUsedIp ?? 'IP desconhecido'})` : 'nunca'}{t.expiresAt ? ` · Expira ${dt(t.expiresAt)}` : ''}</p>
                </div>
                {t.revokedAt ? <Badge tone="danger">Revogado</Badge> : t.expiresAt && new Date(t.expiresAt) < new Date() ? <Badge tone="warning">Expirado</Badge> : (
                  <Button size="sm" variant="ghost" onClick={() => setRevoking(t)}>Revogar</Button>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}
      {creating && <TokenModal onClose={() => setCreating(false)} />}
      <ConfirmDialog open={!!revoking} onClose={() => setRevoking(null)} danger confirmLabel="Revogar" loading={revoke.isPending} onConfirm={() => revoking && revoke.mutate(revoking)}
        title="Revogar token" message={<>Revogar <b className="text-text">{revoking?.name}</b>? Não dá para desfazer: o sistema que usa este token perde o acesso na hora.</>} />
    </>
  );
}

function TokenModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiScope[]>(['contacts:read']);
  const [expires, setExpires] = useState('');
  const [created, setCreated] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => api.post<{ token: string }>('/api/integrations/tokens', { name, scopes, expiresInDays: expires ? Number(expires) : null }),
    onSuccess: r => { setCreated(r.token); void qc.invalidateQueries({ queryKey: ['api-tokens'] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={created ? 'Token criado' : 'Novo token da API'}
      footer={created ? <Button onClick={onClose}>Pronto, copiei</Button> : <><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={name.trim().length < 2 || !scopes.length} onClick={() => save.mutate()}>Criar</Button></>}>
      {created ? (
        <div className="space-y-3">
          <SecretReveal label="Token" value={created} note="Ele não será mostrado de novo. Guarde num lugar seguro (variável de ambiente do seu sistema), nunca no código do site." />
          <p className="text-[13px] text-muted">Use no cabeçalho <code>Authorization: Bearer {created.slice(0, 10)}…</code></p>
        </div>
      ) : (
        <div className="space-y-3">
          <Field label="Nome" hint="Para saber quem usa (ex.: Loja virtual, ERP).">{i => <Input id={i} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="Permissões">{() => (
            <div className="space-y-1">{(Object.keys(API_SCOPES) as ApiScope[]).map(s => (
              <Checkbox key={s} checked={scopes.includes(s)} label={API_SCOPES[s]} description={s} onChange={v => setScopes(v ? [...scopes, s] : scopes.filter(x => x !== s))} />
            ))}</div>
          )}</Field>
          <Field label="Validade">{i => <Select id={i} value={expires} onChange={e => setExpires(e.target.value)}><option value="">Sem validade</option><option value="30">30 dias</option><option value="90">90 dias</option><option value="365">1 ano</option></Select>}</Field>
        </div>
      )}
    </Modal>
  );
}

// ================================================================ webhooks
function WebhooksTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<{ webhooks: Hook[] }>('/api/integrations/webhooks'), refetchInterval: 10000 });
  const [editing, setEditing] = useState<Hook | 'new' | null>(null);
  const [logs, setLogs] = useState<Hook | null>(null);
  const [deleting, setDeleting] = useState<Hook | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['webhooks'] });
  const del = useMutation({ mutationFn: (h: Hook) => api.del(`/api/integrations/webhooks/${h.id}`), onSuccess: () => { setDeleting(null); refresh(); }, onError: e => toast('error', errorMessage(e)) });
  const rotate = useMutation({ mutationFn: (h: Hook) => api.post<{ secret: string }>(`/api/integrations/webhooks/${h.id}/rotate-secret`), onSuccess: r => setSecret(r.secret), onError: e => toast('error', errorMessage(e)) });
  const test = useMutation({ mutationFn: (h: Hook) => api.post(`/api/integrations/webhooks/${h.id}/test`), onSuccess: () => toast('success', 'Evento de teste enviado. Veja o resultado em Entregas.'), onError: e => toast('error', errorMessage(e)) });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} />;
  return (
    <>
      <div className="mb-3 flex justify-end"><Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo webhook</Button></div>
      {q.data!.webhooks.length === 0 ? <Card><EmptyState icon={<Webhook className="size-5" />} title="Nenhum webhook" description="Receba no seu sistema, na hora, cada mensagem, conversa finalizada, contato novo ou venda." /></Card> : (
        <div className="space-y-3">
          {q.data!.webhooks.map(h => (
            <Card key={h.id} className="p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold text-text">{h.name} {h.active ? <Badge tone="success">Ativo</Badge> : <Badge tone="danger">Desativado</Badge>}</p>
                  <p className="break-all font-mono text-[12px] text-muted">{h.url}</p>
                  <p className="mt-1 text-[12px] text-muted">{h.events.join(', ')}</p>
                  {h.disabledReason && <p className="mt-1 text-[12px] text-danger">{h.disabledReason}</p>}
                  {h.stats && <p className="mt-1 text-[12px] text-muted">Últimas 24 h: {h.stats.ok24h} entregues · {h.stats.failed24h} falharam · {h.stats.pending} na fila{h.failureStreak ? ` · ${h.failureStreak} falha(s) seguida(s)` : ''}</p>}
                </div>
                <div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="secondary" onClick={() => setLogs(h)}>Entregas</Button>
                  <Button size="sm" variant="ghost" icon={<Send className="size-4" />} onClick={() => test.mutate(h)}>Testar</Button>
                  <Button size="sm" variant="ghost" icon={<RefreshCw className="size-4" />} onClick={() => rotate.mutate(h)}>Novo segredo</Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(h)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleting(h)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <HookModal hook={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onCreated={s => setSecret(s)} />}
      {logs && <DeliveriesModal hook={logs} onClose={() => setLogs(null)} />}
      <Modal open={!!secret} onClose={() => setSecret(null)} title="Segredo da assinatura" footer={<Button onClick={() => setSecret(null)}>Pronto, copiei</Button>}>
        {secret && <SecretReveal label="Segredo" value={secret} note="Ele não será mostrado de novo. Use para conferir o cabeçalho X-Webhook-Signature (veja a documentação)." />}
      </Modal>
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir webhook" message={<>Excluir <b className="text-text">{deleting?.name}</b> e o histórico de entregas?</>} />
    </>
  );
}

function HookModal({ hook, onClose, onCreated }: { hook: Hook | null; onClose: () => void; onCreated: (secret: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({ name: hook?.name ?? '', url: hook?.url ?? 'https://', events: hook?.events ?? (['message.received'] as WebhookEvent[]), active: hook?.active ?? true });
  const save = useMutation({
    mutationFn: () => (hook ? api.put(`/api/integrations/webhooks/${hook.id}`, f) : api.post<{ secret: string }>('/api/integrations/webhooks', f)),
    onSuccess: r => { void qc.invalidateQueries({ queryKey: ['webhooks'] }); onClose(); if (!hook && r && typeof r === 'object' && 'secret' in r) onCreated((r as { secret: string }).secret); else toast('success', 'Webhook salvo.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={hook ? 'Editar webhook' : 'Novo webhook'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={f.name.trim().length < 2 || !f.events.length} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-3">
        <div className="flex items-end gap-3">
          <Field label="Nome" className="flex-1">{i => <Input id={i} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} />}</Field>
          {hook && <div className="pb-2"><Switch checked={f.active} onChange={v => setF({ ...f, active: v })} label="Ativo" /></div>}
        </div>
        <Field label="Endereço (URL)" hint="Precisa responder 2xx em até 10 segundos. Endereços internos são bloqueados.">{i => <Input id={i} value={f.url} onChange={e => setF({ ...f, url: e.target.value })} placeholder="https://seusistema.com.br/webhooks/atendimento" />}</Field>
        <Field label="Eventos">{() => (
          <div className="space-y-1">{(Object.keys(WEBHOOK_EVENTS) as WebhookEvent[]).map(ev => (
            <Checkbox key={ev} checked={f.events.includes(ev)} label={WEBHOOK_EVENTS[ev]} description={ev} onChange={v => setF({ ...f, events: v ? [...f.events, ev] : f.events.filter(x => x !== ev) })} />
          ))}</div>
        )}</Field>
      </div>
    </Modal>
  );
}

function DeliveriesModal({ hook, onClose }: { hook: Hook; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const q = useQuery({ queryKey: ['deliveries', hook.id, status], queryFn: () => api.get<{ deliveries: Delivery[] }>(`/api/integrations/webhooks/${hook.id}/deliveries${status ? `?status=${status}` : ''}`), refetchInterval: 5000 });
  const retry = useMutation({
    mutationFn: (id: number) => api.post(`/api/integrations/deliveries/${id}/retry`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['deliveries', hook.id] }); toast('success', 'Reenvio na fila.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  const TONE = { success: 'success', failed: 'danger', pending: 'warning' } as const;
  const LABEL = { success: 'Entregue', failed: 'Falhou', pending: 'Na fila' } as const;
  return (
    <Modal open onClose={onClose} size="lg" title={`Entregas — ${hook.name}`}>
      <div className="mb-3 flex gap-1">{[['', 'Todas'], ['pending', 'Na fila'], ['success', 'Entregues'], ['failed', 'Falharam']].map(([v, l]) => (
        <button key={v} onClick={() => setStatus(v)} className={cx('rounded-lg px-3 py-1 text-[13px]', status === v ? 'bg-surface-2 font-medium text-text' : 'text-muted')}>{l}</button>
      ))}</div>
      {q.isLoading ? <LoadingBlock /> : (q.data?.deliveries ?? []).length === 0 ? <p className="py-8 text-center text-sm text-muted">Nenhuma entrega.</p> : (
        <div className="max-h-[60vh] divide-y divide-border overflow-y-auto rounded-lg border border-border">
          {q.data!.deliveries.map(d => (
            <div key={d.id} className="px-3 py-2 text-[13px]">
              <div className="flex cursor-pointer items-center gap-2" onClick={() => setOpen(open === d.id ? null : d.id)}>
                <Badge tone={TONE[d.status]}>{LABEL[d.status]}</Badge>
                <code className="text-text">{d.event}</code>
                <span className="text-muted">{dt(d.createdAt)}</span>
                <span className="ml-auto text-muted">{d.responseStatus ? `HTTP ${d.responseStatus}` : ''}{d.durationMs !== null ? ` · ${d.durationMs} ms` : ''} · {d.attempts} tentativa(s)</span>
                {d.status !== 'success' && <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={e => { e.stopPropagation(); retry.mutate(d.id); }}>Reenviar</Button>}
              </div>
              {d.error && <p className="mt-1 text-danger">{d.error}{d.nextAttemptAt ? ` — nova tentativa ${dt(d.nextAttemptAt)}` : ''}</p>}
              {open === d.id && (
                <div className="mt-2 grid gap-2 md:grid-cols-2">
                  <div><p className="text-[11px] text-muted">Enviado (X-Webhook-Id {d.eventId})</p><pre className="max-h-56 overflow-auto rounded bg-surface-2 p-2 text-[11px]">{JSON.stringify(d.payload, null, 2)}</pre></div>
                  <div><p className="text-[11px] text-muted">Resposta do seu sistema</p><pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px]">{d.responseBody || '—'}</pre></div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <Card className="mt-3"><CardHeader title="Como conferir a assinatura" /><pre className="overflow-x-auto p-4 text-[11px]">{`const esperado = 'v1=' + crypto.createHmac('sha256', SEGREDO)
  .update(req.headers['x-webhook-timestamp'] + '.' + corpoBruto)
  .digest('hex');
if (esperado !== req.headers['x-webhook-signature']) return res.status(401).end();`}</pre></Card>
    </Modal>
  );
}
