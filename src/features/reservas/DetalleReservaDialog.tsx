import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { useSession } from '@/features/auth';
import { Link } from 'react-router-dom';
import { AlertTriangle, CalendarCheck, Clock4, ExternalLink, Pencil, Repeat, Trophy, Trash2, ChevronDown, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { normalizarTelefono } from '@/features/player/utils/telefonoArg';
import { Capacitor } from '@capacitor/core';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type {
  Cancha,
  Reserva,
  Tarifa,
} from '@/types/database';
import { useTarifas } from '@/features/configuracion/hooks/useTarifas';
import {
  resolverTarifa,
  obtenerFranjasDisponibles,
  obtenerTarifasAplicables,
} from './utils/resolverTarifa';
import { ConsumosTurnoSection } from './ConsumosTurnoSection';
import { PersonasTurnoSection } from './PersonasTurnoSection';
import { useActualizarReserva } from './hooks/useActualizarReserva';
import { useReservaPagos } from './hooks/useReservaPagos';
import { useReservaConsumos } from './hooks/useReservaConsumos';
import { useCancelarReserva } from './hooks/useCancelarReserva';
import { useCerrarTurno } from './hooks/useCerrarTurno';
import { useReabrirTurno } from './hooks/useReabrirTurno';
import { useReservaJugadores } from './hooks/useReservaJugadores';
import { useEliminarBloqueoTorneo } from './hooks/useEliminarBloqueoTorneo';
import { useDesbloquearTurnoFijo } from './hooks/useDesbloquearTurnoFijo';
import type { ReservaConTitular } from './hooks/useReservasDelDia';
import {
  derivarEstadoOperativo,
  ESTADO_OPERATIVO_LABEL,
  estadoOperativoColorVar,
  estadoOperativoColorFgVar,
} from './utils/derivarEstadoOperativo';
import { formatearFechaAmigable } from './utils/fechaUtils';
import { formatearHora } from './utils/horaUtils';

// ─────────────────────────────────────────────────────────────────────
// Constantes y helpers locales
// ─────────────────────────────────────────────────────────────────────

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(n);
}

// ─────────────────────────────────────────────────────────────────────
// Componente principal
// ─────────────────────────────────────────────────────────────────────

interface DetalleReservaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reserva: ReservaConTitular | null;
  cancha: Cancha | null;
  readOnly?: boolean;
}

/**
 * Modal de detalle de una reserva existente. Se abre al clickear un
 * bloque de reserva en la grilla. Permite:
 *
 *   - Ver: jugadores (titular + acompañantes), cuenta (total/pagado/saldo),
 *     historial de pagos, observaciones, estado actual.
 *   - Acciones (post-creación, conforme al doc 8.3):
 *     · Cobrar saldo (mini-form inline → RPC fn_cobrar_reserva).
 *     · Marcar como jugada (botón directo, sin confirm).
 *     · Cancelar reserva (con confirmación inline antes de aplicar).
 *     · Editar observaciones (campo único editable post-pago).
 *
 *   - Permite ajustar la duración de un turno abierto según la
 *     configuración, conservando los pagos y consumos ya registrados.
 */
export function DetalleReservaDialog({
  open,
  onOpenChange,
  reserva,
  cancha,
  readOnly,
}: DetalleReservaDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/*
        Layout sticky-header + scroll-body + sticky-footer:
        - `max-h-[90vh]` cap la altura al viewport (en mobile da margen
          para el browser chrome).
        - `flex flex-col` + `gap-0 p-0` reescriben el grid+padding del
          DialogContent default — el padding lo maneja cada zona (header,
          body, footer) para que la línea border-t/-b llegue al borde.
        - `overflow-hidden` evita que el contenido se desborde fuera del
          rounded-lg del modal.
      */}
      <DialogContent className="flex max-h-[90vh] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        {reserva && cancha && (
          <DetalleReservaBody
            // Remount al cambiar de reserva: state interno (cobrandoMode,
            // edición de obs, confirmCancel, reserva local) arranca limpio.
            key={reserva.id}
            initialReserva={reserva}
            cancha={cancha}
            onClose={() => onOpenChange(false)}
            readOnly={readOnly}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

interface DetalleReservaBodyProps {
  initialReserva: ReservaConTitular;
  cancha: Cancha;
  onClose: () => void;
  readOnly?: boolean;
}

function DetalleReservaBody({
  initialReserva,
  cancha,
  onClose,
  readOnly,
}: DetalleReservaBodyProps) {
  const { club, user } = useSession();
  // Excepción aprobada a la regla de permisos granulares: estas acciones
  // (cambiar duración, editar/reabrir un turno cerrado) dependen de RPCs
  // admin-only en el backend, así que el gate se mantiene por rol.
  const isAdmin = user?.rol === 'admin';
  // Estado local de la reserva: arranca con la prop, se actualiza con
  // los returns de las mutations para reflejar cambios sin esperar a
  // que se cierre y re-abra el dialog.
  const [reserva, setReserva] = useState<ReservaConTitular>(initialReserva);

  const tarifasQuery = useTarifas();
  const tarifas = useMemo(() => tarifasQuery.data ?? [], [tarifasQuery.data]);

  const tarifaAplicada = useMemo(() => {
    if (reserva.tarifa_id) {
      return tarifas.find((t) => t.id === reserva.tarifa_id) ?? null;
    }
    const r = resolverTarifa({
      fecha: reserva.fecha,
      hora: reserva.hora_inicio,
      duracion: reserva.duracion_min,
      tarifas,
      tarifaId: cancha.tarifa_id,
    });
    return r.tarifa;
  }, [reserva.tarifa_id, reserva.fecha, reserva.hora_inicio, reserva.duracion_min, tarifas, cancha.tarifa_id]);

  const queryClient = useQueryClient();
  const [editandoFranja, setEditandoFranja] = useState(false);
  const [nuevoMontoStr, setNuevoMontoStr] = useState<string>(() => reserva.monto_total.toString());
  const [nuevaTarifaId, setNuevaTarifaId] = useState<number | null>(() => reserva.tarifa_id ?? null);
  const [nuevaDuracionMin, setNuevaDuracionMin] = useState(() => reserva.duracion_min);
  const [aplicarATodosFijos, setAplicarATodosFijos] = useState(true);
  const [guardandoFranja, setGuardandoFranja] = useState(false);
  const [errorEdicionFranja, setErrorEdicionFranja] = useState<string | null>(null);

  const tarifasHorario = useMemo(
    () =>
      obtenerTarifasAplicables({
        tarifas,
        fecha: reserva.fecha,
        hora: reserva.hora_inicio,
      }).filter((tarifa) => tarifa.duracion_min !== null),
    [tarifas, reserva.fecha, reserva.hora_inicio],
  );
  const opcionesDuracion = useMemo(() => {
    const duraciones = [...new Set([
      ...tarifasHorario.map((tarifa) => tarifa.duracion_min!),
      reserva.duracion_min,
    ])]
      .sort((a, b) => a - b);

    return duraciones.map((duracion) => {
      const tarifa = resolverTarifa({
        fecha: reserva.fecha,
        hora: reserva.hora_inicio,
        duracion,
        tarifas,
      });
      const finMinutos =
        Number(reserva.hora_inicio.slice(0, 2)) * 60 +
        Number(reserva.hora_inicio.slice(3, 5)) +
        duracion;
      const limiteCierre =
        club?.hora_cierre === '00:00' || club?.hora_cierre === '00:00:00'
          ? 24 * 60
          : club?.hora_cierre
            ? Number(club.hora_cierre.slice(0, 2)) * 60 +
              Number(club.hora_cierre.slice(3, 5))
            : null;
      const dentroDeLimites =
        finMinutos <= 24 * 60 &&
        (limiteCierre === null || finMinutos <= limiteCierre);

      return {
        duracion,
        tarifa: tarifa.tarifa,
        monto: tarifa.monto,
        disponible:
          (duracion === reserva.duracion_min ||
            tarifasHorario.some((tarifa) => tarifa.duracion_min === duracion)) &&
          dentroDeLimites &&
          (duracion === reserva.duracion_min ||
            (tarifa.tarifa !== null && tarifa.monto >= reserva.monto_pagado)),
      };
    });
  }, [
    tarifasHorario,
    reserva.duracion_min,
    reserva.fecha,
    reserva.hora_inicio,
    reserva.monto_pagado,
    tarifas,
    club?.hora_cierre,
  ]);
  const franjasEdicionDisponibles = useMemo(
    () =>
      obtenerFranjasDisponibles({
        tarifas,
        fecha: reserva.fecha,
        hora: reserva.hora_inicio,
        duracion: nuevaDuracionMin,
      }),
    [tarifas, reserva.fecha, reserva.hora_inicio, nuevaDuracionMin],
  );
  const cambiaDuracion = nuevaDuracionMin !== reserva.duracion_min;
  const tarifaNuevaDuracion = cambiaDuracion
    ? resolverTarifa({
        fecha: reserva.fecha,
        hora: reserva.hora_inicio,
        duracion: nuevaDuracionMin,
        tarifas,
      })
    : null;

  function handleAbrirEdicionFranja() {
    if (!isAdmin) return;
    setNuevoMontoStr(reserva.monto_total.toString());
    setNuevaTarifaId(reserva.tarifa_id ?? tarifaAplicada?.id ?? null);
    setNuevaDuracionMin(reserva.duracion_min);
    setAplicarATodosFijos(true);
    setErrorEdicionFranja(null);
    setEditandoFranja(true);
  }

  function handleSeleccionarDuracion(duracion: number) {
    setErrorEdicionFranja(null);
    if (duracion === reserva.duracion_min) {
      setNuevaDuracionMin(duracion);
      setNuevoMontoStr(reserva.monto_total.toString());
      setNuevaTarifaId(reserva.tarifa_id ?? tarifaAplicada?.id ?? null);
      return;
    }

    const precio = resolverTarifa({
      fecha: reserva.fecha,
      hora: reserva.hora_inicio,
      duracion,
      tarifas,
    });
    if (!precio.tarifa) {
      setErrorEdicionFranja('No hay una tarifa configurada para esa duración y horario.');
      return;
    }
    if (precio.monto < reserva.monto_pagado) {
      setErrorEdicionFranja('La tarifa configurada es menor a lo que ya fue pagado.');
      return;
    }

    setNuevaDuracionMin(duracion);
    setNuevaTarifaId(precio.tarifa.id);
    setNuevoMontoStr(precio.monto.toString());
  }

  function handleSeleccionarFranja(t: Tarifa) {
    setNuevaTarifaId(t.id);
    setNuevoMontoStr(t.monto.toString());
  }

  async function handleGuardarFranja(e: React.FormEvent) {
    e.preventDefault();
    if (!isAdmin) return;
    setErrorEdicionFranja(null);
    const montoNum = parseFloat(nuevoMontoStr.replace(',', '.'));
    if (isNaN(montoNum) || montoNum < 0) {
      setErrorEdicionFranja('Ingresá un monto válido mayor o igual a 0.');
      return;
    }
    if (montoNum < reserva.monto_pagado) {
      setErrorEdicionFranja(
        `El nuevo monto (${fmtMoney(montoNum)}) no puede ser menor a lo que ya fue pagado (${fmtMoney(reserva.monto_pagado)}).`,
      );
      return;
    }
    if (cambiaDuracion && (!tarifaNuevaDuracion?.tarifa || tarifaNuevaDuracion.monto < reserva.monto_pagado)) {
      setErrorEdicionFranja('No hay una tarifa válida configurada para esa duración y horario.');
      return;
    }

    setGuardandoFranja(true);
    try {
      const updated = await actualizarMutation.mutateAsync({
        id: reserva.id,
        fecha: reserva.fecha,
        changes: cambiaDuracion
          ? { duracion_min: nuevaDuracionMin }
          : { monto_total: montoNum, tarifa_id: nuevaTarifaId },
      });

      // Si es un turno fijo y el usuario eligió aplicar a todos los futuros pendientes sin cobros:
      if (reserva.turno_fijo_id && aplicarATodosFijos && !cambiaDuracion) {
        const { error: errFijos } = await supabase
          .from('reservas')
          .update({
            monto_total: montoNum,
            tarifa_id: nuevaTarifaId,
          })
          .eq('turno_fijo_id', reserva.turno_fijo_id)
          .gte('fecha', reserva.fecha)
          .eq('estado', 'pendiente')
          .eq('monto_pagado', 0);

        if (errFijos) {
          console.error('Error al actualizar turnos futuros del turno fijo:', errFijos);
        } else {
          void queryClient.invalidateQueries({ queryKey: ['reservas'] });
          void queryClient.invalidateQueries({ queryKey: ['reservas-del-dia'] });
        }
      }

      setReserva((prev) => ({
        ...prev,
        monto_total: updated.monto_total ?? montoNum,
        tarifa_id: updated.tarifa_id ?? nuevaTarifaId,
        duracion_min: updated.duracion_min ?? prev.duracion_min,
        hora_fin: updated.hora_fin ?? prev.hora_fin,
        estado: updated.estado ?? prev.estado,
      }));
      setEditandoFranja(false);
    } catch (err) {
      setErrorEdicionFranja(
        err instanceof Error ? err.message : 'No se pudo actualizar la franja / precio.',
      );
    } finally {
      setGuardandoFranja(false);
    }
  }

  const pagosQuery = useReservaPagos(reserva.id);
  const consumosQuery = useReservaConsumos(reserva.id);
  const jugadoresQuery = useReservaJugadores(reserva.id);
  const actualizarMutation = useActualizarReserva(); // solo observaciones
  const cancelarMutation = useCancelarReserva();
  const cerrarMutation = useCerrarTurno();
  const reabrirMutation = useReabrirTurno();
  const eliminarBloqueoTorneoMutation = useEliminarBloqueoTorneo();
  const desbloquearMutation = useDesbloquearTurnoFijo();

  // State de las acciones del footer (cerrar / cancelar).
  // El cobro NO está acá — vive por persona en PersonasTurnoSection
  // desde el paso 4 del módulo cuenta del turno.
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [confirmingCancelTodo, setConfirmingCancelTodo] = useState(false);
  const [accionError, setAccionError] = useState<string | null>(null);
  const [confirmandoMP, setConfirmandoMP] = useState(false);

  const esTorneo = reserva.jugador?.nombre?.startsWith('Torneo: ') || false;
  const nombreTorneo = esTorneo ? reserva.jugador?.nombre?.replace(/^Torneo:\s*/, '') : '';

  const saldo = reserva.monto_total - reserva.monto_pagado;
  const tieneSaldo = saldo > 0;
  const esBloqueadoPorTorneo = (reserva.observaciones ?? '').includes('[Bloqueado por Torneo:');

  // Estado operativo para las guardas de acciones (espejo de la 0055).
  const tienePago = (pagosQuery.data?.length ?? 0) > 0;
  const tieneConsumo = (consumosQuery.data?.length ?? 0) > 0;
  const estaCerrado = reserva.cerrado_en !== null;
  const estaCancelado = reserva.estado === 'cancelada';

  // Si el turno está cerrado, solo el administrador puede modificar o editar (vendedores tienen readOnly)
  const isCerradoBloqueadoParaUsuario = estaCerrado && !isAdmin;
  const efectivoReadOnly = readOnly || isCerradoBloqueadoParaUsuario;

  // La plata ya cobrada se conserva como ingreso de Canchas al cancelar.
  // Solo se bloquea la cancelación si el turno está cerrado o tiene consumos.
  const motivoNoCancelable: string | null = estaCancelado
    ? 'El turno ya está cancelado.'
    : estaCerrado
      ? 'El turno está cerrado; no se puede cancelar.'
      : tieneConsumo
        ? 'Tiene consumos cargados; no se puede cancelar.'
        : null;
  const puedeCancelar = motivoNoCancelable === null;

  // Estado operativo (badge). Mismo cálculo que la grilla / la view.
  const estadoOperativo = derivarEstadoOperativo(
    {
      estado: reserva.estado,
      cerrado_en: reserva.cerrado_en,
      fecha: reserva.fecha,
      hora_inicio: reserva.hora_inicio,
      tieneConsumo,
      tienePago,
    },
    new Date(),
  );

  // Cuenta del turno per-persona (mismo cálculo que PersonasTurnoSection y que
  // el guard de la RPC 0064): `todoSaldado` para el nudge/habilitación del
  // cierre, y `saldoPendiente` (suma de saldos > 0) para el hint de bloqueo.
  const { todoSaldado, saldoPendiente } = useMemo<{
    todoSaldado: boolean;
    saldoPendiente: number;
  }>(() => {
    const personas = jugadoresQuery.data ?? [];
    if (personas.length === 0) return { todoSaldado: false, saldoPendiente: 0 };
    const consumos = consumosQuery.data ?? [];
    const pagos = pagosQuery.data ?? [];
    const totalConsumosPartido = consumos
      .filter((c) => c.tipo_reparto === 'partido')
      .reduce((s, c) => s + c.subtotal, 0);
    const totalConsumosGeneral = consumos
      .filter((c) => c.tipo_reparto === 'general')
      .reduce((s, c) => s + c.subtotal, 0);

    const totalACobrar = reserva.monto_total + totalConsumosPartido + totalConsumosGeneral;
    const totalCobrado = pagos.reduce((acc, p) => acc + p.monto_alquiler + p.monto_consumo, 0);

    return {
      todoSaldado: totalCobrado >= totalACobrar,
      saldoPendiente: Math.max(0, totalACobrar - totalCobrado),
    };
  }, [jugadoresQuery.data, consumosQuery.data, pagosQuery.data, reserva.monto_total]);

  // Cerrar: turno no cancelado, no cerrado Y saldado (0064). El guard de la RPC
  // lo refuerza server-side; acá lo prevenimos para no ofrecer una acción que
  // fallaría con saldo pendiente.
  const puedeCerrar = !estaCancelado && !estaCerrado && todoSaldado;
  const telefonoTitular = reserva.jugador?.telefono
    ? normalizarTelefono(reserva.jugador.telefono)
    : null;

  const getWhatsAppUrlForTemplate = (type: 'confirmacion' | 'cancelacion' | 'torneo'): string | null => {
    if (!telefonoTitular) return null;
    const configTemplates = club?.config.whatsapp_templates;
    const templatesCfg = typeof configTemplates === 'object' && configTemplates !== null && !Array.isArray(configTemplates)
      ? (configTemplates as Record<string, unknown>)[type]
      : undefined;

    const defaultTemplates = {
      confirmacion: 'Hola {nombreCliente}, tu turno en {cancha} para el {fecha} a las {hora} está confirmado.',
      cancelacion: 'Hola {nombreCliente}, tu turno en {cancha} para el {fecha} a las {hora} fue cancelado.',
      torneo: 'Hola {nombreCliente}, te recordamos la invitación al torneo en {cancha} el {fecha} a las {hora}.',
    };

    let template = typeof templatesCfg === 'string' ? templatesCfg : defaultTemplates[type];

    template = template.replace(/{nombreCliente}/g, reserva.jugador?.nombre ?? 'jugador');
    template = template.replace(/{cancha}/g, cancha.nombre);
    template = template.replace(/{fecha}/g, formatearFechaAmigable(reserva.fecha));
    template = template.replace(/{hora}/g, formatearHora(reserva.hora_inicio));
    template = template.replace(/{montoTotal}/g, `${reserva.monto_total}`);
    template = template.replace(/{montoSena}/g, `${reserva.monto_sena}`);

    return `https://wa.me/${telefonoTitular.replace(/[^0-9]/g, '')}?text=${encodeURIComponent(template)}`;
  };

  async function handleEnviarWhatsApp(type: 'confirmacion' | 'cancelacion' | 'torneo'): Promise<void> {
    const url = getWhatsAppUrlForTemplate(type);
    if (!url) return;
    window.open(url, '_blank');
    if (type === 'confirmacion' && reserva.metodo_pago_pre_reserva === 'transferencia' && !reserva.club_confirmada_en && !readOnly) {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('Tu sesión venció. Volvé a iniciar sesión.');
        const apiUrl = Capacitor.isNativePlatform()
          ? 'https://matchogo.vercel.app/api/confirm-booking'
          : '/api/confirm-booking';
        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ reserva_id: reserva.id }),
        });
        const result = await response.json();
        if (!response.ok || !result.success || !result.reserva) {
          throw new Error(result.error || 'No pudimos confirmar el turno.');
        }
        applyReservaUpdate(result.reserva as Reserva);
        void queryClient.invalidateQueries({ queryKey: ['reservas-del-dia'] });
      } catch (err) {
        setAccionError(err instanceof Error ? err.message : 'No pudimos confirmar la reserva.');
      }
    } else if (
      type === 'confirmacion' &&
      reserva.estado === 'pendiente' &&
      reserva.metodo_pago_pre_reserva !== 'mercadopago' &&
      !readOnly
    ) {
      try {
        const updated = await actualizarMutation.mutateAsync({
          id: reserva.id,
          fecha: reserva.fecha,
          changes: { estado: 'senada' },
        });
        applyReservaUpdate(updated);
      } catch (err) {
        setAccionError(
          err instanceof Error
            ? err.message
            : 'No pudimos confirmar la reserva después de abrir WhatsApp.',
        );
      }
    }
  }

  async function handleConfirmarTurno(): Promise<void> {
    setAccionError(null);
    setConfirmandoMP(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Tu sesión venció. Volvé a iniciar sesión.');
      const apiUrl = Capacitor.isNativePlatform()
        ? 'https://matchogo.vercel.app/api/confirm-booking'
        : '/api/confirm-booking';
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ reserva_id: reserva.id }),
      });
      const result = await response.json();
      if (!response.ok || !result.success || !result.reserva) {
        throw new Error(result.error || 'No pudimos confirmar el turno.');
      }
      applyReservaUpdate(result.reserva as Reserva);
      void queryClient.invalidateQueries({ queryKey: ['reservas-del-dia'] });
    } catch (err) {
      setAccionError(err instanceof Error ? err.message : 'No pudimos confirmar el turno.');
    } finally {
      setConfirmandoMP(false);
    }
  }

  /**
   * Las mutations de reservas (actualizar y cobrar) devuelven un Reserva
   * "plano" (sin el join al jugador titular). Para no perder ese dato al
   * actualizar el estado local, lo combinamos con el `jugador` actual.
   */
  function applyReservaUpdate(updated: Reserva): void {
    setReserva({ ...updated, jugador: reserva.jugador });
  }

  async function handleCerrarTurno(): Promise<void> {
    setAccionError(null);
    try {
      const updated = await cerrarMutation.mutateAsync({
        id: reserva.id,
        fecha: reserva.fecha,
      });
      applyReservaUpdate(updated);
    } catch (err) {
      setAccionError(
        err instanceof Error ? err.message : 'No pudimos cerrar el turno.',
      );
    }
  }

  async function handleReabrirTurno(): Promise<void> {
    setAccionError(null);
    try {
      const updated = await reabrirMutation.mutateAsync({
        id: reserva.id,
        fecha: reserva.fecha,
      });
      applyReservaUpdate(updated);
    } catch (err) {
      setAccionError(
        err instanceof Error ? err.message : 'No pudimos reabrir el turno.',
      );
    }
  }

  async function handleConfirmCancel(): Promise<void> {
    setAccionError(null);
    try {
      await cancelarMutation.mutateAsync({
        id: reserva.id,
        fecha: reserva.fecha,
      });
      // Cerramos el dialog: el bloque desaparece de la grilla al refrescar.
      onClose();
    } catch (err) {
      setAccionError(
        err instanceof Error ? err.message : 'No pudimos cancelar la reserva.',
      );
    }
  }

  async function handleConfirmCancelTodo(): Promise<void> {
    setAccionError(null);
    try {
      await eliminarBloqueoTorneoMutation.mutateAsync({
        fecha: reserva.fecha,
        nombre_torneo: nombreTorneo || '',
      });
      onClose();
    } catch (err) {
      setAccionError(
        err instanceof Error ? err.message : 'No pudimos eliminar los bloqueos del torneo.',
      );
    }
  }

  if (esTorneo) {
    const isPendingAny =
      cancelarMutation.isPending || eliminarBloqueoTorneoMutation.isPending;

    return (
      <>
        {/* Header fijo arriba */}
        <DialogHeader className="shrink-0 border-b border-border px-6 pb-4 pt-6">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Trophy className="h-5 w-5" />
            </div>
            <div>
              <DialogTitle className="text-lg font-bold flex items-center gap-2">
                Bloqueo de Torneo
              </DialogTitle>
              <DialogDescription>
                {cancha.nombre} · {formatearHora(reserva.hora_inicio)}–
                {formatearHora(reserva.hora_fin)} ({reserva.duracion_min} min)
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Body scrolleable */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
          {/* Tarjeta del Torneo con estética premium */}
          <div className="relative overflow-hidden rounded-xl border border-primary/20 bg-gradient-to-br from-primary/5 via-transparent to-primary/10 p-5 shadow-sm">
            <div className="flex items-start gap-4">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <Trophy className="h-6 w-6" />
              </div>
              <div className="space-y-1">
                <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-semibold text-primary uppercase tracking-wide">
                  Torneo Activo
                </span>
                <h3 className="text-xl font-bold text-foreground mt-1">
                  {nombreTorneo}
                </h3>
                <p className="text-sm text-muted-foreground mt-2">
                  Esta cancha está reservada exclusivamente para el desarrollo del torneo en esta fecha y horario. No se admiten reservas ni cobros regulares en este bloque.
                </p>
              </div>
            </div>
          </div>

          {/* Información del Turno */}
          <div className="grid grid-cols-2 gap-4 rounded-lg border border-border bg-muted/30 p-4 text-sm">
            <div>
              <span className="block text-xs text-muted-foreground uppercase tracking-wider font-semibold">Fecha</span>
              <span className="font-medium text-foreground">{formatearFechaAmigable(reserva.fecha)}</span>
            </div>
            <div>
              <span className="block text-xs text-muted-foreground uppercase tracking-wider font-semibold">Cancha</span>
              <span className="font-medium text-foreground">{cancha.nombre}</span>
            </div>
            <div className="mt-2">
              <span className="block text-xs text-muted-foreground uppercase tracking-wider font-semibold">Horario</span>
              <span className="font-medium text-foreground">
                {formatearHora(reserva.hora_inicio)} – {formatearHora(reserva.hora_fin)}
              </span>
            </div>
            <div className="mt-2">
              <span className="block text-xs text-muted-foreground uppercase tracking-wider font-semibold">Duración</span>
              <span className="font-medium text-foreground">{reserva.duracion_min} minutos</span>
            </div>
          </div>

          {/* Sección de Confirmaciones / Errores */}
          {accionError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {accionError}
            </div>
          )}

          {confirmingCancel && (
            <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">¿Desbloquear solo este turno?</p>
                  <p className="text-xs text-muted-foreground">
                    Se liberará únicamente esta cancha y horario. Los demás bloques del torneo seguirán activos. Esta acción no se puede deshacer.
                  </p>
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirmingCancel(false)}
                  disabled={isPendingAny}
                >
                  Cancelar
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    void handleConfirmCancel();
                  }}
                  disabled={isPendingAny}
                >
                  {cancelarMutation.isPending ? 'Liberando...' : 'Sí, liberar turno'}
                </Button>
              </div>
            </div>
          )}

          {confirmingCancelTodo && (
            <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-4">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    ¿Eliminar TODO el torneo de hoy?
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Se liberarán todas las canchas y horarios bloqueados por el torneo "{nombreTorneo}" en la fecha {formatearFechaAmigable(reserva.fecha)}. Esta acción no se puede deshacer.
                  </p>
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirmingCancelTodo(false)}
                  disabled={isPendingAny}
                >
                  Cancelar
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    void handleConfirmCancelTodo();
                  }}
                  disabled={isPendingAny}
                >
                  {eliminarBloqueoTorneoMutation.isPending ? 'Eliminando...' : 'Sí, eliminar torneo hoy'}
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Footer fijo */}
        <div className="shrink-0 flex items-center justify-between border-t border-border px-6 py-4 bg-muted/10">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={isPendingAny}
          >
            Cerrar Ventana
          </Button>

          {!readOnly && !confirmingCancel && !confirmingCancelTodo && (
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => {
                  setAccionError(null);
                  setConfirmingCancel(true);
                }}
                disabled={isPendingAny}
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Desbloquear este turno
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  setAccionError(null);
                  setConfirmingCancelTodo(true);
                }}
                disabled={isPendingAny}
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Eliminar torneo de hoy
              </Button>
            </div>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      {/* Header fijo arriba */}
      <DialogHeader className="shrink-0 border-b border-border px-6 pb-4 pt-6">
        <DialogTitle>
          Reserva — {formatearFechaAmigable(reserva.fecha)}
        </DialogTitle>
        <DialogDescription>
          {cancha.nombre} · {formatearHora(reserva.hora_inicio)}–
          {formatearHora(reserva.hora_fin)} ({reserva.duracion_min} min)
        </DialogDescription>
      </DialogHeader>

      {/* Body scrolleable */}
      <div className="flex-1 space-y-5 overflow-y-auto px-6 py-4">
        {/* Estado operativo */}
        <div>
          <span
            className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium"
            style={{
              backgroundColor: estadoOperativoColorVar(estadoOperativo),
              color: estadoOperativoColorFgVar(estadoOperativo),
            }}
          >
            {ESTADO_OPERATIVO_LABEL[estadoOperativo]}
          </span>
          {reserva.metodo_pago_pre_reserva === 'mercadopago' && reserva.mp_estado && (
            <p className="mt-2 text-xs text-muted-foreground">
              {reserva.mp_estado === 'pre_reserva' && 'Pre-reserva Mercado Pago: esperando la seña.'}
              {reserva.mp_estado === 'pago_acreditado' && 'Seña acreditada. Confirmá el turno para avisarle al jugador.'}
              {reserva.mp_estado === 'pago_tardio' && 'El pago de Mercado Pago llegó fuera de término. Revisá antes de confirmar.'}
              {reserva.mp_estado === 'confirmada' && 'Turno confirmado. El jugador ya fue notificado.'}
              {reserva.mp_estado === 'expirada' && 'La pre-reserva venció y el horario quedó libre.'}
            </p>
          )}
        </div>

        {/* Franja horaria y precio del turno */}
        {editandoFranja && isAdmin ? (
          <form
            onSubmit={handleGuardarFranja}
            className="space-y-3 rounded-lg border border-primary/40 bg-primary/[0.03] p-3.5 shadow-sm"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Clock4 className="h-4 w-4 text-primary" />
                <h5 className="text-xs font-bold uppercase tracking-wider text-primary">
                  Cambiar franja o ajustar precio
                </h5>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEditandoFranja(false)}
                className="h-6 w-6 p-0"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>

            {errorEdicionFranja && (
              <p className="text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded p-2">
                {errorEdicionFranja}
              </p>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="duracion-reserva" className="text-xs font-semibold">
                Duración del turno
              </Label>
              <select
                id="duracion-reserva"
                value={nuevaDuracionMin}
                onChange={(e) => handleSeleccionarDuracion(Number(e.target.value))}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground"
                disabled={tarifasQuery.isLoading || tarifasQuery.isError}
              >
                {opcionesDuracion.map((opcion) => (
                  <option
                    key={opcion.duracion}
                    value={opcion.duracion}
                    disabled={!opcion.disponible}
                  >
                    {opcion.duracion} min
                    {opcion.tarifa ? ` · ${fmtMoney(opcion.monto)}` : ' · Sin tarifa configurada'}
                  </option>
                ))}
              </select>
              {tarifasQuery.isError && (
                <p className="text-xs text-destructive">
                  No se pudieron cargar las tarifas: {tarifasQuery.error.message}
                </p>
              )}
              {cambiaDuracion ? (
                <p className="text-[11px] text-muted-foreground">
                  El nuevo monto se toma de la tarifa configurada. Los pagos y consumos existentes se conservan y el saldo se recalcula.
                </p>
              ) : null}
              <Label className="text-xs font-semibold">Franja / precio</Label>
              {cambiaDuracion && tarifaNuevaDuracion?.tarifa ? (
                <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
                  {tarifaNuevaDuracion.tarifa.nombre} · {fmtMoney(tarifaNuevaDuracion.monto)}
                </div>
              ) : franjasEdicionDisponibles.length > 0 && !cambiaDuracion ? (
                <div className="flex flex-wrap gap-1.5">
                  {franjasEdicionDisponibles.map((t) => {
                    const isSelected = nuevaTarifaId === t.id && nuevoMontoStr === t.monto.toString();
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => handleSeleccionarFranja(t)}
                        className={cn(
                          'rounded-md border px-2.5 py-1 text-xs font-medium transition-all flex items-center gap-1.5',
                          isSelected
                            ? 'border-primary bg-primary text-primary-foreground shadow-sm font-semibold'
                            : 'border-border bg-background text-foreground hover:bg-muted',
                        )}
                      >
                        <span>{t.nombre}</span>
                        <span className={cn('text-[11px] font-semibold tabular-nums', isSelected ? 'text-primary-foreground' : 'text-primary')}>
                          {fmtMoney(t.monto)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : cambiaDuracion ? (
                <p className="text-xs text-destructive">
                  No hay una tarifa configurada para esa duración y horario.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No hay franjas configuradas para esta duración/horario.
                </p>
              )}
            </div>

            {!cambiaDuracion && <div className="space-y-1">
              <Label htmlFor="edicion-monto-reserva" className="text-xs">
                Monto del turno ($)
              </Label>
              <Input
                id="edicion-monto-reserva"
                type="number"
                step="0.01"
                min={reserva.monto_pagado}
                value={nuevoMontoStr}
                onChange={(e) => setNuevoMontoStr(e.target.value)}
                className="h-8 text-xs font-semibold tabular-nums"
                required
              />
              {reserva.monto_pagado > 0 && (
                <p className="text-[11px] text-muted-foreground">
                  Mínimo: {fmtMoney(reserva.monto_pagado)} (ya cobrado a los jugadores).
                </p>
              )}
            </div>}

            {Boolean(reserva.turno_fijo_id) && !cambiaDuracion && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 space-y-1.5 text-xs">
                <p className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                  <Repeat className="h-3.5 w-3.5 text-amber-700 dark:text-amber-400" />
                  Turno Fijo recurrente
                </p>
                <div className="space-y-1.5 pt-0.5">
                  <label className="flex items-start gap-2 cursor-pointer text-foreground">
                    <input
                      type="radio"
                      name="alcance_edicion_fijo"
                      checked={aplicarATodosFijos}
                      onChange={() => setAplicarATodosFijos(true)}
                      className="mt-0.5 accent-primary"
                    />
                    <span>
                      <strong>Aplicar a este y todos los turnos futuros pendientes</strong> de este turno fijo (no tener que cambiar uno por uno)
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer text-muted-foreground">
                    <input
                      type="radio"
                      name="alcance_edicion_fijo"
                      checked={!aplicarATodosFijos}
                      onChange={() => setAplicarATodosFijos(false)}
                      className="mt-0.5 accent-primary"
                    />
                    <span>Cambiar únicamente el precio de este turno ({formatearFechaAmigable(reserva.fecha)})</span>
                  </label>
                </div>
              </div>
            )}
            {Boolean(reserva.turno_fijo_id) && cambiaDuracion && (
              <p className="text-[11px] text-muted-foreground">
                El cambio de duración se aplica solo a este turno, no a las demás fechas del turno fijo.
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setEditandoFranja(false)}
                className="h-7 text-xs"
              >
                Cancelar
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={guardandoFranja}
                className="h-7 text-xs bg-primary text-primary-foreground"
              >
                {guardandoFranja
                  ? 'Guardando…'
                  : cambiaDuracion
                    ? 'Confirmar duración y precio'
                    : 'Confirmar nuevo precio'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 shadow-sm">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Clock4 className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-xs font-semibold text-foreground">
                    {tarifaAplicada?.nombre ?? (reserva.turno_fijo_id ? 'Tarifa Turno Fijo' : 'Tarifa General')}
                  </span>
                  {reserva.turno_fijo_id && (
                    <span className="rounded bg-amber-500/10 text-amber-700 dark:text-amber-400 px-1.5 py-0.2 text-[10px] font-medium border border-amber-500/20">
                      Turno Fijo
                    </span>
                  )}
                  <span className="text-xs text-muted-foreground">·</span>
                  <span className="text-xs font-semibold tabular-nums text-foreground">
                    {fmtMoney(reserva.monto_total)}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground truncate">
                  {tarifaAplicada ? (
                    <>
                      Franja:{' '}
                      {tarifaAplicada.desde_hora
                        ? `${tarifaAplicada.desde_hora.slice(0, 5)}–${tarifaAplicada.hasta_hora?.slice(0, 5)}`
                        : 'Todo horario'}
                      {tarifaAplicada.duracion_min ? ` (${tarifaAplicada.duracion_min} min)` : ''}
                    </>
                  ) : (
                    'Sin franja horaria específica asociada'
                  )}
                </p>
              </div>
            </div>

            {isAdmin && (
              <div className="flex items-center gap-1.5">
                {!readOnly && !estaCancelado && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleAbrirEdicionFranja}
                    className="h-7 text-xs"
                  >
                    <Pencil className="mr-1 h-3 w-3" />
                    Cambiar franja / precio
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  asChild
                  className="h-7 text-xs text-muted-foreground hover:text-foreground"
                  title="Ir a configurar franjas horarias"
                >
                  <Link to="/app/configuracion/tarifas" target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="mr-1 h-3 w-3" />
                    Ver franjas
                  </Link>
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Mensaje de aviso si está cerrado y es vendedor */}
        {isCerradoBloqueadoParaUsuario && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-400">
            <strong>Turno cerrado:</strong> Solo los administradores pueden editar turnos o consumos de turnos que ya fueron cerrados.
          </div>
        )}

        {/* Personas del turno: gestión de personas (paso 1b) + división
            de la cuenta (paso 3) + COBRO por persona (paso 4). Cada
            persona muestra su parte, su estado (debe / pagó / pagó
            parcial) y, si debe, un botón de Cobrar con mini-form
            inline. La RPC fn_cobrar_persona_turno valida el monto con
            p_monto_esperado para protegerse de race con cambios
            concurrentes. */}
        <PersonasTurnoSection
          reservaId={reserva.id}
          montoAlquiler={reserva.monto_total}
          fecha={reserva.fecha}
          estadoReserva={reserva.estado}
          readOnly={efectivoReadOnly}
        />

        {/* Cuenta del alquiler — referencia contable compacta.
            Desde el paso 4, el cobro vive por persona en
            PersonasTurnoSection (arriba). Este bloque queda como info
            histórica del escalar monto_pagado del alquiler. Línea única,
            sin Label, jerarquía visual baja para no competir con la
            acción principal. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-md border border-border bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground">
          <span className="font-semibold uppercase tracking-wide">
            Cuenta del alquiler
          </span>
          <span>
            Total{' '}
            <span className="font-medium tabular-nums text-foreground">
              {fmtMoney(reserva.monto_total)}
            </span>
          </span>
          <span>·</span>
          <span>
            Pagado{' '}
            <span className="font-medium tabular-nums text-foreground">
              {fmtMoney(reserva.monto_pagado)}
            </span>
          </span>
          <span>·</span>
          <span>
            Saldo{' '}
            <span
              className={cn(
                'font-semibold tabular-nums',
                tieneSaldo ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {fmtMoney(saldo)}
            </span>
          </span>
        </div>

        {/* Consumos del turno (paso 2 del módulo cuenta del turno).
            Vive aparte de la Cuenta del alquiler — la suma "alquiler +
            consumos" se muestra como chip informativo dentro de la
            sección, pero NO se unifica el saldo cobrable (eso es paso 4). */}
        <ConsumosTurnoSection
          reservaId={reserva.id}
          montoAlquiler={reserva.monto_total}
          readOnly={efectivoReadOnly}
        />

        {/* Observaciones */}
        <ObservacionesSection
          reserva={reserva}
          onSave={async (value) => {
            const updated = await actualizarMutation.mutateAsync({
              id: reserva.id,
              fecha: reserva.fecha,
              changes: { observaciones: value },
            });
            applyReservaUpdate(updated);
          }}
          readOnly={efectivoReadOnly}
        />

      </div>

      {/*
        Footer fijo. Desde el paso 4 del módulo cuenta del turno, el
        cobro vive por persona en PersonasTurnoSection. Acá quedan dos
        acciones globales:
          - Marcar jugada (transición de estado)
          - Cancelar reserva (con confirm inline)
        El `accionError` queda arriba del contenido del footer cuando
        hay un error en las acciones globales.
      */}
      <div className="shrink-0 space-y-3 border-t border-border px-6 py-4">
        {accionError && (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
          >
            {accionError}
          </div>
        )}

        {/* Si el turno está cerrado y el usuario es Admin, opción para volver a abrir el turno */}
        {estaCerrado && isAdmin && !confirmingCancel && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-primary/30 bg-primary/5 p-3">
            <div>
              <p className="text-sm font-semibold text-foreground">Turno cerrado</p>
              <p className="text-xs text-muted-foreground">Como administrador podés reabrir este turno para modificarlo o registrar cobros.</p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void handleReabrirTurno();
              }}
              disabled={reabrirMutation.isPending}
            >
              {reabrirMutation.isPending ? 'Reabriendo…' : 'Volver a abrir turno'}
            </Button>
          </div>
        )}

        {/* Nudge "todos pagaron, ¿cerrás?" — aviso suave con el botón a mano.
            El cierre NO es automático: aunque esté todo pagado se puede
            seguir consumiendo, por eso se cierra a mano. */}
        {puedeCerrar && todoSaldado && !confirmingCancel && !readOnly && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
            style={{
              borderColor: 'hsl(var(--estado-op-cerrado) / 0.4)',
              backgroundColor: 'hsl(var(--estado-op-cerrado) / 0.08)',
            }}
          >
            <p className="text-sm text-foreground">
              Todos pagaron. ¿Cerrás el turno?
            </p>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                void handleCerrarTurno();
              }}
              disabled={cerrarMutation.isPending}
            >
              {cerrarMutation.isPending ? 'Cerrando…' : 'Cerrar turno'}
            </Button>
          </div>
        )}

        {confirmingCancel ? (
          <div className="space-y-3 rounded-md border border-destructive/40 bg-destructive/5 p-3">
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  ¿Cancelar esta reserva?
                </p>
                <p className="text-xs text-muted-foreground">
                  {tienePago
                    ? `Se conservarán los ${fmtMoney(reserva.monto_pagado)} ya cobrados como ingreso de Canchas (no se devolverán). La reserva se cancelará y el horario quedará libre.`
                    : 'La reserva se cancelará y el horario quedará libre.'}
                  {'turno_fijo_id' in reserva && reserva.turno_fijo_id
                    ? ' Si es un turno fijo, el turno fijo en sí NO se eliminará, sino que este día quedará disponible para alquilar.'
                    : ''}
                  {' '}Esta acción no se puede deshacer.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setConfirmingCancel(false)}
                disabled={cancelarMutation.isPending}
              >
                No, mantener
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => {
                  void handleConfirmCancel();
                }}
                disabled={cancelarMutation.isPending}
              >
                {cancelarMutation.isPending ? 'Cancelando…' : 'Sí, cancelar'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-end justify-end gap-2">
              {!readOnly &&
                !reserva.club_confirmada_en &&
                (reserva.mp_estado === 'pago_acreditado' ||
                  (reserva.metodo_pago_pre_reserva === 'transferencia' && reserva.estado === 'pendiente')) && (
                <Button
                  type="button"
                  onClick={() => void handleConfirmarTurno()}
                  disabled={confirmandoMP}
                  className="gap-2"
                >
                  <CalendarCheck className="h-4 w-4" />
                  {confirmandoMP ? 'Confirmando…' : 'Confirmar turno'}
                </Button>
              )}
            {/* Saldo pendiente: no se ofrece "Cerrar turno" (la RPC 0064 lo
                rechazaría). Hint con el total a cobrar antes de poder cerrar. */}
            {!estaCancelado && !estaCerrado && !todoSaldado && saldoPendiente > 0 && (
              <p
                className="self-center text-[11px]"
                style={{ color: 'hsl(var(--estado-senada))' }}
              >
                Hay{' '}
                <span className="font-semibold tabular-nums">
                  {fmtMoney(saldoPendiente)}
                </span>{' '}
                sin cobrar · Saldá el turno antes de cerrar.
              </p>
            )}
            <div className="flex flex-col items-end gap-1">
              {telefonoTitular ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={cerrarMutation.isPending || actualizarMutation.isPending}
                      className="gap-2"
                    >
                      <span>Enviar WhatsApp</span>
                      <ChevronDown className="h-4 w-4 opacity-50" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onClick={() => {
                        setAccionError(null);
                        void handleEnviarWhatsApp('confirmacion');
                      }}
                      className="cursor-pointer"
                    >
                      Confirmar Reserva
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => {
                        setAccionError(null);
                        void handleEnviarWhatsApp('cancelacion');
                      }}
                      className="cursor-pointer"
                    >
                      Avisar Cancelación
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => {
                        setAccionError(null);
                        void handleEnviarWhatsApp('torneo');
                      }}
                      className="cursor-pointer"
                    >
                      Recordatorio Torneo
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  Titular sin teléfono válido. Agregá el número en la ficha del jugador para enviar WhatsApp.
                </p>
              )}
              {esBloqueadoPorTorneo && !readOnly && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={desbloquearMutation.isPending}
                  onClick={async () => {
                    setAccionError(null);
                    try {
                      await desbloquearMutation.mutateAsync({
                        id: reserva.id,
                        fecha: reserva.fecha,
                      });
                      onClose();
                    } catch (err) {
                      setAccionError(
                        err instanceof Error ? err.message : 'No pudimos desbloquear el turno fijo.'
                      );
                    }
                  }}
                  className="gap-2 border-emerald-500/30 text-emerald-600 hover:bg-emerald-500/10 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
                >
                  {desbloquearMutation.isPending ? 'Desbloqueando...' : 'Desbloquear turno fijo'}
                </Button>
              )}
              {!readOnly && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setAccionError(null);
                    setConfirmingCancel(true);
                  }}
                  disabled={!puedeCancelar}
                  title={motivoNoCancelable ?? undefined}
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive disabled:text-muted-foreground disabled:hover:bg-transparent"
                >
                  {'turno_fijo_id' in reserva && reserva.turno_fijo_id ? 'Liberar turno (solo por hoy)' : 'Cancelar reserva'}
                </Button>
              )}
              {!puedeCancelar && motivoNoCancelable && (
                <span className="text-[11px] text-muted-foreground">
                  {motivoNoCancelable}
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Sub-componentes
// ─────────────────────────────────────────────────────────────────────

interface ObservacionesSectionProps {
  reserva: ReservaConTitular;
  onSave: (value: string | null) => Promise<void>;
  readOnly?: boolean;
}

function ObservacionesSection({ reserva, onSave, readOnly }: ObservacionesSectionProps) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(reserva.observaciones ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave(): Promise<void> {
    setError(null);
    setPending(true);
    try {
      const trimmed = value.trim();
      await onSave(trimmed === '' ? null : trimmed);
      setEditing(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos guardar las observaciones.',
      );
    } finally {
      setPending(false);
    }
  }

  if (!editing) {
    return (
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>Observaciones</Label>
          {!readOnly && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setValue(reserva.observaciones ?? '');
                setError(null);
                setEditing(true);
              }}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <Pencil className="h-3 w-3" />
              Editar
            </Button>
          )}
        </div>
        <p className="text-sm text-muted-foreground">
          {reserva.observaciones ?? (
            <span className="italic">Sin observaciones.</span>
          )}
        </p>
      </section>
    );
  }

  return (
    <section className="space-y-2">
      <Label htmlFor="reserva-obs-edit">Observaciones</Label>
      <textarea
        id="reserva-obs-edit"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled={pending}
        rows={3}
        maxLength={500}
        placeholder="Notas internas del turno…"
        className="flex min-h-[72px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      />
      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setEditing(false)}
          disabled={pending}
        >
          Cancelar
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => {
            void handleSave();
          }}
          disabled={pending}
        >
          {pending ? 'Guardando…' : 'Guardar'}
        </Button>
      </div>
    </section>
  );
}
