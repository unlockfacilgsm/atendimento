import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Building2, ChevronRight, Eye, EyeOff } from 'lucide-react';
import { useAuth, type LoginChallenge, type TenantChoice } from '../../lib/auth';
import { errorMessage } from '../../lib/api';
import { Button, Card, Field, Input } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';
import { CodeStep } from './CodeStep';

export function PasswordInput({ id, value, onChange, autoComplete, minLength }: { id: string; value: string; onChange: (v: string) => void; autoComplete: string; minLength?: number }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input id={id} type={show ? 'text' : 'password'} autoComplete={autoComplete} required minLength={minLength} value={value} onChange={e => onChange(e.target.value)} className="pr-10 [&::-ms-reveal]:hidden" />
      <button type="button" onClick={() => setShow(s => !s)} aria-label={show ? 'Esconder senha' : 'Mostrar senha'}
        className="absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted hover:text-text cursor-pointer">
        {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </button>
    </div>
  );
}

export function LoginPage() {
  const { login, verifyLoginCode } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const notice = (location.state as { notice?: string } | null)?.notice ?? null;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [choices, setChoices] = useState<TenantChoice[] | null>(null);
  const [challenge, setChallenge] = useState<LoginChallenge | null>(null);

  async function submit(tenantId?: string) {
    setError(null);
    setLoading(true);
    try {
      const r = await login(email, password, tenantId);
      if (r.ok) navigate('/', { replace: true });
      else if ('code' in r) { setChoices(null); setChallenge(r.code); }
      else setChoices(r.tenants);
    } catch (err) {
      setError(errorMessage(err));
      setChoices(null);
    } finally {
      setLoading(false);
    }
  }

  if (challenge) {
    return (
      <AuthLayout title="Confirme que é você" subtitle="Por segurança, pedimos um código ao entrar em um dispositivo novo.">
        <CodeStep
          challenge={challenge} trustOption submitLabel="Entrar"
          onVerify={async (id, code, trust) => { await verifyLoginCode(id, code, trust); navigate('/', { replace: true }); }}
          onBack={() => { setChallenge(null); setPassword(''); }}
        />
      </AuthLayout>
    );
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
          {notice && <p role="status" className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-text">{notice}</p>}
          <Field label="E-mail">{id => <Input id={id} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="login-password" className="block text-[13px] font-medium text-text">Senha</label>
              <Link to="/esqueci-senha" state={{ email }} className="inline-block py-1.5 text-xs font-medium text-primary hover:underline">Esqueci minha senha</Link>
            </div>
            <PasswordInput id="login-password" value={password} onChange={setPassword} autoComplete="current-password" />
          </div>
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading}>Entrar</Button>
        </form>
      </Card>
      <p className="mt-6 text-center text-sm text-muted">Ainda não tem conta? <Link to="/cadastro" className="font-medium text-primary hover:underline">Criar empresa</Link></p>
    </AuthLayout>
  );
}
