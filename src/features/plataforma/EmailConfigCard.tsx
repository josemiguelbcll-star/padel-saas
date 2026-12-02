import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail, MailCheck, MailWarning, Send } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { supabase } from '@/lib/supabase';
import { Capacitor } from '@capacitor/core';

interface EmailAdminStatus {
  resend_configurado: boolean;
  from_email: string;
  supabase_configurado: boolean;
}

function apiUrl(path: string): string {
  return Capacitor.isNativePlatform()
    ? `https://matchogo.vercel.app/api/${path}`
    : `/api/${path}`;
}

async function getAccessToken(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Sesión expirada. Volvé a iniciar sesión.');
  return token;
}

async function fetchEmailStatus(): Promise<EmailAdminStatus> {
  const token = await getAccessToken();
  const res = await fetch(apiUrl('email-admin'), {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'No se pudo consultar el estado del email.');
  return data as EmailAdminStatus;
}

async function sendTestEmail(to: string): Promise<{ emailId?: string }> {
  const token = await getAccessToken();
  const res = await fetch(apiUrl('email-admin'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ to }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? 'No se pudo enviar el correo de prueba.');
  return data;
}

/**
 * Card del panel de plataforma: estado de la integración de email
 * (Resend) y envío de un correo de prueba. Las credenciales viven en
 * las env vars de Vercel — acá solo se verifica que estén y se prueba
 * el envío real.
 */
export function EmailConfigCard() {
  const queryClient = useQueryClient();
  const [testEmail, setTestEmail] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; texto: string } | null>(null);

  const statusQuery = useQuery({
    queryKey: ['email-admin-status'],
    queryFn: fetchEmailStatus,
    staleTime: 60_000,
  });

  const testMutation = useMutation({
    mutationFn: sendTestEmail,
    onSuccess: (data) => {
      setFeedback({
        ok: true,
        texto: `Correo de prueba enviado${data.emailId ? ` (ID ${data.emailId})` : ''}. Revisá la casilla de entrada y spam.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['email-admin-status'] });
    },
    onError: (err) => {
      setFeedback({
        ok: false,
        texto: err instanceof Error ? err.message : 'Error al enviar la prueba.',
      });
    },
  });

  const status = statusQuery.data;
  const todoOk = status?.resend_configurado && status?.supabase_configurado;

  return (
    <section className="rounded-xl border border-border bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-primary/10 p-2 text-primary">
            {todoOk ? (
              <MailCheck className="h-5 w-5" aria-hidden="true" />
            ) : statusQuery.isLoading ? (
              <Mail className="h-5 w-5" aria-hidden="true" />
            ) : (
              <MailWarning className="h-5 w-5 text-amber-500" aria-hidden="true" />
            )}
          </div>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Email transaccional (Resend)
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Vouchers y confirmaciones de reserva que reciben los jugadores.
            </p>
          </div>
        </div>

        {statusQuery.isLoading && (
          <span className="text-xs text-muted-foreground">Verificando…</span>
        )}
        {status && (
          <div className="flex flex-col items-end gap-1 text-xs">
            <span
              className={
                status.resend_configurado
                  ? 'font-medium text-emerald-600 dark:text-emerald-400'
                  : 'font-medium text-destructive'
              }
            >
              {status.resend_configurado
                ? `Resend configurado · ${status.from_email}`
                : 'RESEND_API_KEY no configurada en Vercel'}
            </span>
            {!status.supabase_configurado && (
              <span className="font-medium text-destructive">
                Faltan env vars de Supabase en el servidor
              </span>
            )}
          </div>
        )}
      </div>

      {statusQuery.error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {statusQuery.error.message}
        </p>
      )}

      {status?.resend_configurado && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Input
            type="email"
            value={testEmail}
            onChange={(e) => {
              setTestEmail(e.target.value);
              setFeedback(null);
            }}
            placeholder="email@destino.com"
            className="h-8 w-56 text-xs"
            aria-label="Email para prueba"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testMutation.isPending || !testEmail.includes('@')}
            onClick={() => {
              setFeedback(null);
              testMutation.mutate(testEmail.trim());
            }}
          >
            <Send className="h-3.5 w-3.5" />
            {testMutation.isPending ? 'Enviando…' : 'Enviar prueba'}
          </Button>
          {feedback && (
            <span
              className={`text-xs ${feedback.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}
            >
              {feedback.texto}
            </span>
          )}
        </div>
      )}

      {!status?.resend_configurado && status && (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          Para activarlo: agregá <code>RESEND_API_KEY</code> y{' '}
          <code>RESEND_FROM_EMAIL</code> en Vercel → Settings → Environment
          Variables y redeployá.
        </p>
      )}
    </section>
  );
}
