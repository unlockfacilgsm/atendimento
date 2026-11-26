import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Building2, ChevronRight } from 'lucide-react';
import { useAuth, type TenantChoice } from '../../lib/auth';
import { errorMessage } from '../../lib/api';
import { Button, Card, Field, Input } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [choices, setChoices] = useState<TenantChoice[] | null>(null);

  async function submit(tenantId?: string) {
    setError(null);
    setLoading(true);
    try {
      const r = await login(email, password, tenantId);
      if (!r.ok) setChoices(r.tenants);
      else navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
      setChoices(null);
    } finally {
      setLoading(false);
    }
  }

  if (choices) {
    return (
      <AuthLayout title="Escolha a empresa" subtitle="Seu acesso está ativo em mais de uma empresa.">
        <Card className="divide-y divide-border overflow-hidden">
          {choices.map(t => (
            <button key={t.id} disabled={loading} onClick={() => void submit(t.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-2 cursor-pointer disabled:opacity-50">
              <span className="flex size-9 items-center justify-center rounded-lg bg-surface-2 text-muted"><Building2 className="size-4" /></span>
              <span className="flex-1 truncate text-sm font-medium text-text">{t.name}</span>
              <ChevronRight className="size-4 text-muted" />
            </button>
          ))}
        </Card>
        <div className="mt-4 space-y-3"><FormError message={error} /><Button variant="ghost" className="w-full" onClick={() => setChoices(null)}>Voltar</Button></div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Entrar" subtitle="Acesse a central de atendimento da sua empresa.">
      <Card className="p-6">
        <form className="space-y-4" onSubmit={(e: FormEvent) => { e.preventDefault(); void submit(); }}>
          <Field label="E-mail">{id => <Input id={id} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
          <Field label="Senha">{id => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />}</Field>
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading}>Entrar</Button>
        </form>
      </Card>
      <p className="mt-6 text-center text-sm text-muted">Ainda não tem conta? <Link to="/cadastro" className="font-medium text-primary hover:underline">Criar empresa</Link></p>
      <p className="mt-2 text-center text-xs text-muted">Esqueceu a senha? Peça ao administrador da sua empresa para redefinir.</p>
    </AuthLayout>
  );
}
