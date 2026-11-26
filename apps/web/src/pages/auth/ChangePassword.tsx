import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { Button, Card, Field, Input, useToast } from '../../components/ui';
import { AuthLayout, FormError } from './AuthLayout';

/** Formulário de troca de senha (usado no 1º acesso e em "Minha conta"). */
export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next !== confirm) { setError('A confirmação não confere com a nova senha.'); return; }
    setLoading(true);
    try {
      await api.post('/api/auth/change-password', { currentPassword: current, newPassword: next });
      toast('success', 'Senha alterada. Suas outras sessões foram encerradas.');
      setCurrent(''); setNext(''); setConfirm('');
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      <Field label="Senha atual">{id => <Input id={id} type="password" required autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} />}</Field>
      <Field label="Nova senha" hint="Pelo menos 10 caracteres, com letras e números.">{id => <Input id={id} type="password" required minLength={10} autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} />}</Field>
      <Field label="Confirmar nova senha">{id => <Input id={id} type="password" required autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)} />}</Field>
      <FormError message={error} />
      <Button type="submit" loading={loading}>Salvar nova senha</Button>
    </form>
  );
}

export function ForcedPasswordChange() {
  const { reload, logout } = useAuth();
  return (
    <AuthLayout title="Crie sua senha" subtitle="Você entrou com uma senha temporária. Defina uma senha pessoal para continuar.">
      <Card className="p-6"><PasswordForm onDone={() => void reload()} /></Card>
      <Button variant="ghost" className="mt-4 w-full" onClick={() => void logout()}>Sair</Button>
    </AuthLayout>
  );
}
