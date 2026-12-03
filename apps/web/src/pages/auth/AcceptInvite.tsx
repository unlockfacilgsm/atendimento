import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { Button, Card, ErrorBlock, Field, Input, LoadingBlock } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';
import { CodeStep, type ChallengeInfo } from './CodeStep';
import { PasswordInput } from './Login';

interface InviteInfo { company: string; role: string; email: string; name: string | null; accountExists: boolean }

export function AcceptInvitePage() {
  const { token = '' } = useParams();
  const { acceptToken } = useAuth();
  const navigate = useNavigate();
  const inv = useQuery({ queryKey: ['invite', token], queryFn: () => api.get<InviteInfo>(`/api/auth/invites/${encodeURIComponent(token)}`), retry: false });
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const data = inv.data!;
    if (!data.accountExists && password !== confirm) { setError('As duas senhas não são iguais.'); return; }
    setError(null); setLoading(true);
    try {
      setChallenge(await api.post<ChallengeInfo>('/api/auth/invites/accept', { token, password, name: data.accountExists ? undefined : (name || data.name || undefined) }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  if (challenge) {
    return (
      <AuthLayout title="Confirme seu e-mail" subtitle="Falta pouco: seu acesso é liberado assim que você confirmar o código.">
        <CodeStep
          challenge={challenge} submitLabel="Confirmar e entrar"
          onBack={() => setChallenge(null)}
          onVerify={async (challengeId, code) => {
            const r = await api.post<{ accessToken: string }>('/api/auth/invites/accept/verify', { challengeId, code });
            await acceptToken(r.accessToken);
            navigate('/', { replace: true });
          }}
        />
      </AuthLayout>
    );
  }

  if (inv.isLoading) return <AuthLayout title="Convite"><LoadingBlock /></AuthLayout>;
  if (inv.error || !inv.data) {
    return (
      <AuthLayout title="Convite indisponível">
        <ErrorBlock error={inv.error ?? new Error('Convite não encontrado.')} />
        <p className="mt-6 text-center text-sm text-muted"><Link to="/login" className="font-medium text-primary hover:underline">Ir para a tela de entrada</Link></p>
      </AuthLayout>
    );
  }
  const d = inv.data;
  return (
    <AuthLayout title={`Entrar na equipe de ${d.company}`} subtitle={<>Você foi convidado como <span className="font-medium text-text">{d.role}</span>.</>}>
      <Card className="p-6">
        <form className="space-y-4" onSubmit={submit}>
          <Field label="E-mail">{id => <Input id={id} value={d.email} readOnly disabled />}</Field>
          {d.accountExists ? (
            <Field label="Sua senha atual" hint="Este e-mail já tem conta. Use a mesma senha de sempre.">{id => <PasswordInput id={id} value={password} onChange={setPassword} autoComplete="current-password" />}</Field>
          ) : (
            <>
              <Field label="Seu nome">{id => <Input id={id} required minLength={2} autoComplete="name" value={name || d.name || ''} onChange={e => setName(e.target.value)} />}</Field>
              <Field label="Crie uma senha" hint="Pelo menos 10 caracteres, com letras e números.">{id => <PasswordInput id={id} value={password} onChange={setPassword} autoComplete="new-password" minLength={10} />}</Field>
              <Field label="Repita a senha">{id => <PasswordInput id={id} value={confirm} onChange={setConfirm} autoComplete="new-password" />}</Field>
            </>
          )}
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading}>Continuar</Button>
        </form>
      </Card>
    </AuthLayout>
  );
}
