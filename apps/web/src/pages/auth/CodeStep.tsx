import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MailCheck } from 'lucide-react';
import { api, ApiError, errorMessage } from '../../lib/api';
import { Button, Card, Checkbox, Input } from '../../components/ui';
import { FormError } from './AuthLayout';

export interface ChallengeInfo { challengeId: string; email: string; expiresInSec: number; resendInSec: number }

/** Tela "digite o código que enviamos para m***@e****.com", com reenvio e contagem regressiva. */
export function CodeStep({ challenge, onVerify, onBack, trustOption, children, submitLabel = 'Confirmar' }: {
  challenge: ChallengeInfo;
  onVerify: (challengeId: string, code: string, trust: boolean) => Promise<void>;
  onBack: () => void;
  trustOption?: boolean;
  children?: ReactNode;
  submitLabel?: string;
}) {
  const [current, setCurrent] = useState(challenge);
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(true);
  const [wait, setWait] = useState(challenge.resendInSec);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, [current.challengeId]);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(w => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function submit(e?: FormEvent, value = code) {
    e?.preventDefault();
    if (loading) return;
    if (value.length !== 6) { setError('Digite os 6 dígitos do código.'); return; }
    setError(null); setInfo(null); setLoading(true);
    try {
      await onVerify(current.challengeId, value, trust);
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
      inputRef.current?.focus();
    } finally {
      setLoading(false);
    }
  }

  async function resend() {
    setError(null); setInfo(null); setResending(true);
    try {
      const next = await api.post<ChallengeInfo>('/api/auth/code/resend', { challengeId: current.challengeId });
      setCurrent(next);
      setWait(next.resendInSec);
      setCode('');
      setInfo('Enviamos um código novo. O anterior deixou de valer.');
    } catch (err) {
      const retry = err instanceof ApiError ? (err.details as { retryInSec?: number } | undefined)?.retryInSec : undefined;
      if (retry) setWait(retry);
      setError(errorMessage(err));
    } finally {
      setResending(false);
    }
  }

  return (
    <Card className="p-6">
      <div className="mb-5 flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-primary"><MailCheck className="size-4" /></span>
        <p className="text-sm text-muted">Enviamos um código de 6 dígitos para <span className="font-medium text-text">{current.email}</span>. Ele vale por {Math.round(current.expiresInSec / 60)} minutos.</p>
      </div>
      <form className="space-y-4" onSubmit={submit}>
        <Input
          ref={inputRef} aria-label="Código de 6 dígitos" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000"
          className="text-center font-mono text-2xl tracking-[0.5em]" value={code}
          onChange={e => {
            const v = e.target.value.replace(/\D/g, '').slice(0, 6);
            setCode(v);
            if (v.length === 6 && !trustOption && !children) void submit(undefined, v);
          }}
        />
        {children}
        {trustOption && <Checkbox checked={trust} onChange={setTrust} label="Confiar neste dispositivo" description="Não pedir código neste navegador por 30 dias. Não marque em computador compartilhado." />}
        <FormError message={error} />
        {info && <p className="text-sm text-success" role="status">{info}</p>}
        <Button type="submit" className="w-full" loading={loading} disabled={code.length !== 6}>{submitLabel}</Button>
      </form>
      <div className="mt-4 flex items-center justify-between text-sm">
        <button type="button" onClick={onBack} className="text-muted hover:text-text cursor-pointer">Voltar</button>
        {wait > 0
          ? <span className="text-muted">Reenviar em {wait} s</span>
          : <button type="button" onClick={() => void resend()} disabled={resending} className="font-medium text-primary hover:underline cursor-pointer disabled:opacity-50">Reenviar código</button>}
      </div>
      <p className="mt-3 text-xs text-muted">Não chegou? Confira a caixa de spam ou promoções.</p>
    </Card>
  );
}
