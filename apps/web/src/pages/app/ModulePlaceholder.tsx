import { Clock3 } from 'lucide-react';
import type { ModuleDef } from '../../components/modules';
import { Badge, Card, PageHeader } from '../../components/ui';

// Módulo ainda não entregue: deixa claro que não está pronto, em qual fase
// entra e o que vai ter. Nada aqui finge funcionar.
export function ModulePlaceholder({ module: m }: { module: ModuleDef }) {
  return (
    <div className="animate-in">
      <PageHeader title={m.label} description={m.summary} />
      <Card className="p-8">
        <div className="mx-auto max-w-lg text-center">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-surface-2 text-muted"><m.icon className="size-6" /></div>
          <Badge tone="primary"><Clock3 className="size-3" />Entra na Fase {m.phase}</Badge>
          <h2 className="mt-3 text-lg font-semibold text-text">Este módulo ainda está em desenvolvimento</h2>
          <p className="mt-1 text-sm text-muted">Ele aparece no menu para você ver a estrutura completa da plataforma, mas ainda não tem funções ativas.</p>
          {m.upcoming && (
            <ul className="mt-6 space-y-2 text-left text-sm text-muted">
              {m.upcoming.map(item => <li key={item} className="flex gap-2"><span className="mt-2 size-1.5 shrink-0 rounded-full bg-primary" />{item}</li>)}
            </ul>
          )}
        </div>
      </Card>
    </div>
  );
}
