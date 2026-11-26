import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { platformApi, errorMessage } from '../../lib/api';
import { Badge, Button, Card, CardHeader, Field, Input, PageHeader, useToast } from '../../components/ui';
import { usePlatform } from './PlatformApp';

export function SecurityPage() {
  const { me, reload } = usePlatform();
  const toast = useToast();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const start = useMutation({
    mutationFn: () => platformApi.post<{ secret: string; qr: string }>('/api/platform/auth/totp/setup'),
    onSuccess: setSetup, onError: e => toast('error', errorMessage(e)),
  });
  const enable = useMutation({
    mutationFn: () => platformApi.post('/api/platform/auth/totp/enable', { code }),
    onSuccess: async () => { setSetup(null); setCode(''); await reload(); toast('success', 'Verificação em duas etapas ativada.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <div className="animate-in">
      <PageHeader title="Segurança" />
      <Card className="max-w-xl">
        <CardHeader title="Verificação em duas etapas" description="Pede um código do aplicativo autenticador (Google Authenticator, Authy…) a cada login no painel do SaaS."
          actions={me?.totpEnabled ? <Badge tone="success"><ShieldCheck className="size-3" />Ativa</Badge> : <Badge tone="warning">Desativada</Badge>} />
        <div className="p-5">
          {me?.totpEnabled ? <p className="text-sm text-muted">Tudo certo. O código será pedido nos próximos logins.</p> : !setup ? (
            <Button loading={start.isPending} onClick={() => start.mutate()}>Configurar</Button>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-muted">1. Escaneie o QR Code com o aplicativo autenticador.</p>
              <img src={setup.qr} alt="QR Code da verificação em duas etapas" className="size-44 rounded-lg border border-border bg-white p-2" />
              <p className="text-xs text-muted">Sem câmera? Digite a chave: <code className="font-mono text-text">{setup.secret}</code></p>
              <Field label="2. Digite o código de 6 dígitos">{id => <Input id={id} inputMode="numeric" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} className="max-w-40 text-center font-mono tracking-[0.3em]" />}</Field>
              <Button loading={enable.isPending} disabled={code.length !== 6} onClick={() => enable.mutate()}>Ativar</Button>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
