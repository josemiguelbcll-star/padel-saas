import { useEffect, useState } from 'react';
import { useSession } from '@/features/auth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MessageCircle, Send, ShieldCheck } from 'lucide-react';
import {
  useGuardarWhatsappConfig,
  useTestWhatsapp,
  useWhatsappConfig,
} from '../hooks/useWhatsappConfig';
import { esTelefonoValido, errorTelefono } from '@/features/player/utils/telefonoArg';

/**
 * Configuración de WhatsApp Business API (Meta Cloud API) por club —
 * migración 0212. Habilita los recordatorios automáticos de turnos fijos
 * (edge function whatsapp-recordatorios, cron diario 08:00 ART).
 *
 * Solo visible/usable para admin (la RLS de club_whatsapp_config ya lo
 * garantiza, pero ocultamos la card a no-admins).
 */
export function WhatsappConfigCard() {
  const { club, user } = useSession();
  const esAdmin = user?.rol === 'admin';
  const clubId = club?.id ?? null;

  const configQuery = useWhatsappConfig(esAdmin ? clubId : null);
  const guardar = useGuardarWhatsappConfig();
  const testSend = useTestWhatsapp();

  const [activo, setActivo] = useState(false);
  const [numeroMostrar, setNumeroMostrar] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [templateName, setTemplateName] = useState('recordatorio_turno');
  const [idiomaTemplate, setIdiomaTemplate] = useState('es_AR');
  const [telefonoPrueba, setTelefonoPrueba] = useState('');
  const [msg, setMsg] = useState<{ tipo: 'ok' | 'err'; texto: string } | null>(
    null,
  );

  const cfg = configQuery.data;

  // Pre-llenar cuando llega la config (solo campos no-secretos).
  useEffect(() => {
    if (!cfg) return;
    setActivo(cfg.activo);
    setNumeroMostrar(cfg.numero_mostrar ?? '');
    setPhoneNumberId(cfg.phone_number_id ?? '');
    setWabaId(cfg.waba_id ?? '');
    setTemplateName(cfg.template_name || 'recordatorio_turno');
    setIdiomaTemplate(cfg.idioma_template || 'es_AR');
    setAccessToken(''); // nunca precargar el secreto
  }, [cfg]);

  if (!esAdmin || !club) return null;

  const tokenGuardado = Boolean(cfg?.access_token);
  const telefonoPruebaError = telefonoPrueba
    ? errorTelefono(telefonoPrueba)
    : null;

  async function handleGuardar() {
    setMsg(null);
    try {
      await guardar.mutateAsync({
        club_id: clubId as number,
        activo,
        numero_mostrar: numeroMostrar.trim() || null,
        phone_number_id: phoneNumberId.trim() || null,
        waba_id: wabaId.trim() || null,
        access_token: accessToken.trim() || null,
        keep_token: accessToken.trim() === '',
        template_name: templateName.trim() || 'recordatorio_turno',
        idioma_template: idiomaTemplate.trim() || 'es_AR',
      });
      setMsg({ tipo: 'ok', texto: 'Configuración de WhatsApp guardada.' });
      setAccessToken('');
    } catch (err) {
      setMsg({
        tipo: 'err',
        texto: err instanceof Error ? err.message : 'No se pudo guardar.',
      });
    }
  }

  async function handleTest() {
    setMsg(null);
    if (!esTelefonoValido(telefonoPrueba)) {
      setMsg({ tipo: 'err', texto: 'Ingresá un teléfono argentino válido.' });
      return;
    }
    try {
      const res = await testSend.mutateAsync({
        club_id: clubId as number,
        telefono: telefonoPrueba,
      });
      setMsg({
        tipo: 'ok',
        texto: res.detalle ?? 'Mensaje de prueba enviado.',
      });
    } catch (err) {
      setMsg({
        tipo: 'err',
        texto: err instanceof Error ? err.message : 'Falló el envío de prueba.',
      });
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-sm space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <MessageCircle className="h-5 w-5 text-green-600" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              WhatsApp Business (API)
            </h3>
            <p className="text-xs text-muted-foreground">
              Recordatorios automáticos a titulares de turnos fijos el día del
              turno (08:00). Requiere cuenta de WhatsApp Business conectada a
              Meta Cloud API.
            </p>
          </div>
        </div>
        <label className="flex items-center gap-2 text-xs font-medium text-muted-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={activo}
            onChange={(e) => setActivo(e.target.checked)}
            className="h-4 w-4 rounded border-input"
          />
          Activo
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="wa-numero" className="text-xs">
            Número del club (visible)
          </Label>
          <Input
            id="wa-numero"
            value={numeroMostrar}
            onChange={(e) => setNumeroMostrar(e.target.value)}
            placeholder="+54 9 387 000 0000"
            className="h-9 text-sm"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-phone-id" className="text-xs">
            Phone Number ID (Meta)
          </Label>
          <Input
            id="wa-phone-id"
            value={phoneNumberId}
            onChange={(e) => setPhoneNumberId(e.target.value)}
            placeholder="123456789012345"
            className="h-9 text-sm font-mono"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-waba" className="text-xs">
            WhatsApp Business Account ID
          </Label>
          <Input
            id="wa-waba"
            value={wabaId}
            onChange={(e) => setWabaId(e.target.value)}
            placeholder="123456789012345"
            className="h-9 text-sm font-mono"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-token" className="text-xs">
            Access Token{' '}
            {tokenGuardado && (
              <span className="text-muted-foreground">
                (guardado — dejá vacío para conservar)
              </span>
            )}
          </Label>
          <Input
            id="wa-token"
            type="password"
            value={accessToken}
            onChange={(e) => setAccessToken(e.target.value)}
            placeholder={tokenGuardado ? '•••••••• guardado' : 'EAA...'}
            className="h-9 text-sm font-mono"
            autoComplete="off"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-template" className="text-xs">
            Plantilla aprobada en Meta
          </Label>
          <Input
            id="wa-template"
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            placeholder="recordatorio_turno"
            className="h-9 text-sm font-mono"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="wa-idioma" className="text-xs">
            Idioma de la plantilla
          </Label>
          <Input
            id="wa-idioma"
            value={idiomaTemplate}
            onChange={(e) => setIdiomaTemplate(e.target.value)}
            placeholder="es_AR"
            className="h-9 text-sm font-mono"
          />
        </div>
      </div>

      <p className="text-[11px] text-muted-foreground leading-relaxed">
        La plantilla debe tener <strong>5 parámetros</strong> en el cuerpo, en
        este orden: 1) nombre del jugador, 2) nombre del club, 3) cancha,
        4) fecha (DD/MM/AAAA), 5) hora (HH:MM). Ej:{' '}
        <em>
          "Hola {'{{1}}'}, te recordamos tu turno fijo en {'{{2}}'} —{' '}
          {'{{3}}'} el {'{{4}}'} a las {'{{5}}'}. ¿Confirmás tu asistencia?"
        </em>
      </p>

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <div className="flex items-center gap-2">
          <Input
            value={telefonoPrueba}
            onChange={(e) => setTelefonoPrueba(e.target.value)}
            placeholder="Teléfono para prueba (ej. 3874211234)"
            className="h-9 w-56 text-sm"
            aria-invalid={!!telefonoPruebaError}
          />
          {telefonoPruebaError && (
            <p className="text-[11px] text-destructive">{telefonoPruebaError}</p>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handleTest()}
          disabled={testSend.isPending || guardar.isPending}
        >
          <Send className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          {testSend.isPending ? 'Enviando…' : 'Enviar prueba'}
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => void handleGuardar()}
          disabled={guardar.isPending || configQuery.isLoading}
          className="ml-auto"
        >
          {guardar.isPending ? 'Guardando…' : 'Guardar configuración'}
        </Button>
      </div>

      {msg && (
        <p
          className={`flex items-center gap-1.5 text-xs font-medium ${
            msg.tipo === 'ok'
              ? 'text-green-600 dark:text-green-400'
              : 'text-destructive'
          }`}
        >
          {msg.tipo === 'ok' && (
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {msg.texto}
        </p>
      )}
    </div>
  );
}
