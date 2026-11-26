import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { platformApi } from '../../lib/api';
import { actionLabel, fmtDateTime } from '../../lib/format';
import { Button, Card, ErrorBlock, LoadingBlock, PageHeader } from '../../components/ui';

interface Entry { id: number; tenant_id: string | null; tenant_name: string | null; action: string; actor_kind: string; actor_email: string | null; ip: string | null; created_at: string }

export function PlatformAuditPage() {
  const q = useInfiniteQuery({
    queryKey: ['p-audit'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => platformApi.get<{ entries: Entry[]; nextBefore: number | null }>(`/api/platform/audit?limit=100${pageParam ? `&before=${pageParam}` : ''}`),
    getNextPageParam: last => last.nextBefore,
  });
  return (
    <div className="animate-in">
      <PageHeader title="Auditoria" description="Todas as operações importantes, de todas as empresas." />
      <Card>
        {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : (
          <>
            <ul className="divide-y divide-border">
              {q.data!.pages.flatMap(p => p.entries).map(e => (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-5 py-2.5 text-sm">
                  <span className="w-36 shrink-0 text-xs text-muted">{fmtDateTime(e.created_at)}</span>
                  <span className="flex-1 text-text">{actionLabel(e.action)}{e.tenant_id && <> · <Link to={`/saas/empresas/${e.tenant_id}`} className="text-primary hover:underline">{e.tenant_name}</Link></>}</span>
                  <span className="text-xs text-muted">{e.actor_email ?? (e.actor_kind === 'system' ? 'Sistema' : '—')}{e.ip ? ` · ${e.ip}` : ''}</span>
                </li>
              ))}
            </ul>
            {q.hasNextPage && <div className="border-t border-border p-3 text-center"><Button size="sm" variant="secondary" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Carregar mais</Button></div>}
          </>
        )}
      </Card>
    </div>
  );
}
