import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api';
import { Button, Card, Field, Input } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';
import { CodeStep, type ChallengeInfo } from './CodeStep';
import { PasswordInput } from './Login';

export function ForgotPasswordPage() {
  const navigate = useNavigate();
  const initial = (useLocation().state as { email?: string } | null)?.email ?? '';
  const [email, setEmail] = useState(initial);
  const [challenge, setChallenge] = useState<ChallengeInfo | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function request(e: FormEvent) {
    e.preventDefault();
    setError(null); setLoading(true);
    try {
      setChallenge(await api.post<ChallengeInfo>('/api/auth/password/forgot', { email }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  if (challenge) {
    return (
      <AuthLayout title="Crie uma nova senha" subtitle="Se o e-mail tiver conta, você vai receber um código em instantes.">
        <CodeStep
          challenge={challenge} submitLabel="Salvar nova senha"
          onBack={() => setChallenge(null)}
          onVerify={async (challengeId, code) => {
            if (password.length < 10) throw new Error('A nova senha precisa ter pelo menos 10 caracteres, com letras e números.');
            if (password !== confirm) throw new Error('As duas senhas não são iguais.');
            await api.post('/api/auth/password/reset', { challengeId, code, newPassword: password });
            navigate('/login', { replace: true, state: { notice: 'Senha alterada. Entre com a nova senha. Os outros acessos abertos foram encerrados.' } });
          }}
        >
          <Field label="Nova senha" hint="Pelo menos 10 caracteres, com letras e números.">{id => <PasswordInput id={id} value={password} onChange={setPassword} autoComplete="new-password" minLength={10} />}</Field>
          <Field label="Repita a nova senha">{id => <Input id={id} type="password" autoComplete="new-password" required value={confirm} onChange={e => setConfirm(e.target.value)} />}</Field>
        </CodeStep>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout title="Esqueci minha senha" subtitle="Informe seu e-mail. Enviaremos um código para criar uma nova senha.">
      <Card className="p-6">
        <form className="space-y-4" onSubmit={request}>
          <Field label="E-mail">{id => <Input id={id} type="email" autoComplete="username" required autoFocus value={email} onChange={e => setEmail(e.target.value)} />}</Field>
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading}>Enviar código</Button>
        </form>
      </Card>
      <p className="mt-6 text-center text-sm text-muted"><Link to="/login" className="font-medium text-primary hover:underline">Voltar para entrar</Link></p>
    </AuthLayout>
  );
}
