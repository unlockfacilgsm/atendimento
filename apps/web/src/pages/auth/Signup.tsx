import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { FEATURE_KEYS, LIMIT_KEYS, type FeatureKey, type LimitKey } from '@jarvis/shared';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { fmtMoney } from '../../lib/format';
import { Button, Card, ErrorBlock, Field, Input, LoadingBlock, cx } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';
import { CodeStep, type ChallengeInfo } from './CodeStep';
import { PasswordInput } from './Login';

interface PublicPlan {
  key: string; name: string; description: string; priceCents: number; currency: string; billingInterval: string; trialDays: number;
  limits: Partial<Record<LimitKey, number | null>>; features: Partial<Record<FeatureKey, boolean>>;
}

const SHOWN_LIMITS: LimitKey[] = ['users', 'whatsapp_numbers', 'conversations_month', 'chatbots', 'ai_agents'];

export function SignupPage() {
  const { acceptToken } = useAuth();
  const navigate = useNavigate();
  const plans = useQuery({ queryKey: ['public-plans'], queryFn: () => api.get<{ plans: PublicPlan[] }>('/api/public/plans') });
  const [planKey, setPlanKey] = useState('');
  const [form, setForm] = useState({ companyName: '', name: '', email: '', password: '' });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);

  useEffect(() => {
    const list = plans.data?.plans;
    if (list?.length && !planKey) setPlanKey((list.find(p => p.trialDays > 0) ?? list[0]).key);
  }, [plans.data, planKey]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      setChallenge(await api.post<ChallengeInfo>('/api/auth/signup', { ...form, planKey }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm(f => ({ ...f, [k]: e.target.value }));

  if (challenge) {
    return (
      <AuthLayout title="Confirme seu e-mail" subtitle="Falta pouco: a conta é criada assim que você confirmar o código.">
        <CodeStep
          challenge={challenge} submitLabel="Confirmar e criar conta"
          onBack={() => setChallenge(null)}
          onVerify={async (challengeId, code) => {
            const r = await api.post<{ accessToken: string }>('/api/auth/signup/verify', { challengeId, code });
            await acceptToken(r.accessToken);
            navigate('/', { replace: true });
          }}
        />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout wide title="Crie a conta da sua empresa" subtitle="Escolha um plano. Você pode mudar depois.">
      {plans.isLoading ? <LoadingBlock /> : plans.error ? <ErrorBlock error={plans.error} onRetry={() => void plans.refetch()} /> : (
        <div className="mb-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {plans.data!.plans.map(p => (
            <button key={p.key} type="button" aria-pressed={planKey === p.key} onClick={() => setPlanKey(p.key)}
              className={cx('rounded-xl border bg-surface p-4 text-left transition cursor-pointer', planKey === p.key ? 'border-primary ring-4 ring-[var(--ring)]' : 'border-border hover:border-muted/50')}>
              <div className="flex items-center justify-between"><span className="font-semibold text-text">{p.name}</span>{planKey === p.key && <Check className="size-4 text-primary" />}</div>
              <p className="mt-2 text-lg font-semibold text-text">{p.priceCents === 0 ? 'Grátis' : fmtMoney(p.priceCents, p.currency)}{p.priceCents > 0 && <span className="text-xs font-normal text-muted">/{p.billingInterval === 'year' ? 'ano' : 'mês'}</span>}</p>
              {p.trialDays > 0 && <p className="text-xs text-primary">{p.trialDays} dias grátis para testar</p>}
              <ul className="mt-3 space-y-1 text-xs text-muted">
                {SHOWN_LIMITS.map(k => <li key={k}>{LIMIT_KEYS[k]}: <span className="text-text">{p.limits[k] === null || p.limits[k] === undefined ? 'ilimitado' : p.limits[k]}</span></li>)}
                {(Object.keys(FEATURE_KEYS) as FeatureKey[]).filter(k => p.features[k]).length > 0 &&
                  <li className="pt-1">{(Object.keys(FEATURE_KEYS) as FeatureKey[]).filter(k => p.features[k]).map(k => FEATURE_KEYS[k]).join(' · ')}</li>}
              </ul>
            </button>
          ))}
        </div>
      )}
      <Card className="mx-auto max-w-md p-6">
        <form className="space-y-4" onSubmit={submit}>
          <Field label="Nome da empresa">{id => <Input id={id} required minLength={2} value={form.companyName} onChange={set('companyName')} autoComplete="organization" />}</Field>
          <Field label="Seu nome">{id => <Input id={id} required minLength={2} value={form.name} onChange={set('name')} autoComplete="name" />}</Field>
          <Field label="E-mail">{id => <Input id={id} type="email" required value={form.email} onChange={set('email')} autoComplete="email" />}</Field>
          <Field label="Senha" hint="Pelo menos 10 caracteres, com letras e números.">{id => <PasswordInput id={id} value={form.password} onChange={v => setForm(f => ({ ...f, password: v }))} autoComplete="new-password" minLength={10} />}</Field>
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading} disabled={!planKey}>Continuar</Button>
        </form>
      </Card>
      <p className="mt-6 text-center text-sm text-muted">Já tem conta? <Link to="/login" className="font-medium text-primary hover:underline">Entrar</Link></p>
    </AuthLayout>
  );
}
