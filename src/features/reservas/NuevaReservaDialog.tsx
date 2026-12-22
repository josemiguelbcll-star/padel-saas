import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ExternalLink, GraduationCap, Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { useTarifas } from '@/features/configuracion/hooks/useTarifas';
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import type { Cancha, Tarifa } from '@/types/database';
import {
  JugadorAutocomplete,
  type JugadorSeleccionado,
} from './JugadorAutocomplete';
import { useCrearReserva, type CrearReservaInput } from './hooks/useCrearReserva';
import {
  ESTADOS_INICIALES,
  nuevaReservaCamposSchema,
  type EstadoInicial,
  type MedioPagoForm,
} from './nuevaReservaSchema';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import {
  formatearFechaAmigable,
  formatearHora,
} from './index';
import {
  resolverTarifa,
  obtenerFranjasDisponibles,
} from './utils/resolverTarifa';
import { normalizarHora, sumarMinutos } from './utils/horaUtils';
import { supabase } from '@/lib/supabase';

export interface NuevoReservaSlot {
  cancha: Cancha;
  /** 'YYYY-MM-DD' */
  fecha: string;
  /** 'HH:MM:SS' */
  hora: string;
  /**
   * Duraciones (minutos) que la franja permite arrancando en este inicio.
   * ≥1. Si hay más de una, el modal deja elegir; si hay una, va directo.
   */
  duracionesPermitidas: number[];
}

interface NuevaReservaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slot: NuevoReservaSlot | null;
  onCrearClase?: (slot: NuevoReservaSlot) => void;
}

/**
 * Modal para crear una reserva nueva. Se abre con un slot pre-cargado
 * (cancha + fecha + hora + duraciones que la franja permite). Si la franja
 * ofrece más de una duración, el usuario elige; si ofrece una, va directo.
 * La tarifa sugerida sale de resolverTarifa (por franja horaria — todavía
 * NO depende de la duración; eso es el próximo proyecto) y es editable a
 * mano. Dispara la RPC fn_crear_reserva al confirmar.
 */
export function NuevaReservaDialog({
  open,
  onOpenChange,
  slot,
  onCrearClase,
}: NuevaReservaDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        {slot && (
          <NuevaReservaBody
            key={`${slot.cancha.id}-${slot.fecha}-${slot.hora}`}
            slot={slot}
            onDone={() => onOpenChange(false)}
            onCrearClase={onCrearClase}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// ─────────────────────────────────────────────────────────────────────

const MAX_ACOMPAÑANTES = 3;

const MEDIO_PAGO_LABEL: Record<MedioPagoForm, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  mp: 'Mercado Pago',
  tarjeta: 'Tarjeta',
  otro: 'Otro',
};

const MEDIOS_PAGO_SIN_MP = ['efectivo', 'transferencia', 'tarjeta', 'otro'] as const;

const ESTADO_LABEL: Record<EstadoInicial, string> = {
  pendiente: 'Pendiente',
  senada: 'Señado',
  pagada: 'Pagado',
};

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(n);
}

interface NuevaReservaBodyProps {
  slot: NuevoReservaSlot;
  onDone: () => void;
  onCrearClase?: (slot: NuevoReservaSlot) => void;
}

type FieldErrors = Partial<
  Record<
    | 'titular'
    | 'hora'
    | 'monto_total'
    | 'estado'
    | 'monto_pagado'
    | 'medio_pago'
    | 'form',
    string
  >
>;

function NuevaReservaBody({ slot, onDone, onCrearClase }: NuevaReservaBodyProps) {
  const tarifasQuery = useTarifas();
  const crearMutation = useCrearReserva();

  // Necesitamos tarifas para sembrar el monto sugerido. Si está cargando
  // mostramos un skeleton compacto. Horarios y franjas ya no se usan
  // acá (duración del partido es fija = DURACION_PARTIDO_MIN).
  if (tarifasQuery.isLoading) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Nueva reserva</DialogTitle>
          <DialogDescription>Cargando tarifas del club…</DialogDescription>
        </DialogHeader>
        <div className="space-y-3" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-10 animate-pulse rounded-md border border-border bg-muted/40"
            />
          ))}
        </div>
      </>
    );
  }

  return (
    <NuevaReservaBodyReady
      slot={slot}
      onDone={onDone}
      tarifas={tarifasQuery.data ?? []}
      crearMutation={crearMutation}
      onCrearClase={onCrearClase}
    />
  );
}

interface NuevaReservaBodyReadyProps {
  slot: NuevoReservaSlot;
  onDone: () => void;
  tarifas: Tarifa[];
  crearMutation: ReturnType<typeof useCrearReserva>;
  onCrearClase?: (slot: NuevoReservaSlot) => void;
}

function NuevaReservaBodyReady({
  slot,
  onDone,
  tarifas,
  crearMutation,
  onCrearClase,
}: NuevaReservaBodyReadyProps) {
  const allowedDurations = useMemo(() => {
    const fromSlot = slot.duracionesPermitidas.filter((d) => d > 0);
    const fromTarifas = tarifas
      .map((t) => t.duracion_min)
      .filter((d): d is number => typeof d === 'number' && d > 0);
    const pool = [...fromSlot, ...fromTarifas, 60, 90, 120];
    const unique = Array.from(new Set(pool)).sort((a, b) => a - b);
    return unique;
  }, [slot.duracionesPermitidas, tarifas]);

  // Hora de inicio editable. Se pre-carga del slot tocado en la grilla,
  // pero el operador puede correrla (ej. 16:30) mientras no se solape: la
  // grilla sólo propone inicios "tileados" por franja, así que sin esto no
  // hay forma de arrancar un turno en un inicio intermedio.
  const [hora, setHora] = useState<string>(() => formatearHora(slot.hora));

  const [duracion, setDuracion] = useState<number>(() => {
    const firstSlot = slot.duracionesPermitidas[0];
    if (typeof firstSlot === 'number' && slot.duracionesPermitidas.length === 1 && allowedDurations.includes(firstSlot)) {
      return firstSlot;
    }
    if (allowedDurations.includes(90)) return 90;
    const firstAllowed = allowedDurations[0];
    return typeof firstAllowed === 'number' ? firstAllowed : 90;
  });

  // Tarifa sugerida por (cancha tarifa_id o fecha, hora, DURACIÓN). Recalcula al cambiar la
  // duración → tarifa 2D (0051): resolverTarifa filtra por duración y la
  // tarifa específica de esa duración gana sobre la de "cualquier duración".
  const tarifaResuelta = useMemo(
    () =>
      resolverTarifa({
        fecha: slot.fecha,
        hora,
        tarifas,
        duracion,
        tarifaId: slot.cancha.tarifa_id,
      }),
    [slot.fecha, hora, slot.cancha.tarifa_id, tarifas, duracion],
  );

  const [titular, setTitular] = useState<JugadorSeleccionado | null>(null);
  const [acompañantes, setAcompañantes] = useState<
    Array<JugadorSeleccionado | null>
  >([]);
  const [montoTotal, setMontoTotal] = useState<string>(
    tarifaResuelta.monto.toString(),
  );
  // Si el usuario editó el monto a mano, no lo pisamos al recalcular la
  // tarifa por duración (espejo de montoPagadoTouched).
  const [montoTotalTouched, setMontoTotalTouched] = useState(false);
  const { club, user } = useSession();
  const puedeConfigurarFranjas = getPermiso(user, 'configuracion', 'editar');
  const depositoObligatorio = false; // Bypass downpayment requirement for admin panel bookings
  const [estado, setEstado] = useState<EstadoInicial>(
    depositoObligatorio ? 'senada' : 'pendiente',
  );
  const [montoPagado, setMontoPagado] = useState<string>('0');
  const [montoPagadoTouched, setMontoPagadoTouched] = useState(false);
  const [medioPago, setMedioPago] = useState<MedioPagoForm | null>(
    depositoObligatorio ? 'transferencia' : null,
  );
  const mediosPagoDisponibles: readonly MedioPagoForm[] = depositoObligatorio
    ? ['transferencia']
    : MEDIOS_PAGO_SIN_MP;
  const [observaciones, setObservaciones] = useState<string>('');
  const [errors, setErrors] = useState<FieldErrors>({});

  // Seña por cancha (0214): si la cancha la requiere, se puede eximir en
  // ESTE turno sin tocar la config de la cancha.
  const canchaPideSena = slot.cancha.sena_requerida === true;
  const canchaSinSena = slot.cancha.sena_requerida === false;
  const [exentaSena, setExentaSena] = useState(false);

  const cuentasQuery = useCuentas();
  const cuentasActivas = useMemo(() => {
    return (cuentasQuery.data ?? []).filter((c) => c.activa);
  }, [cuentasQuery.data]);

  const [selectedCuentaId, setSelectedCuentaId] = useState<number | null>(null);

  const franjasDisponibles = useMemo(() => {
    return obtenerFranjasDisponibles({
      tarifas,
      fecha: slot.fecha,
      hora,
      duracion,
    });
  }, [tarifas, slot.fecha, hora, duracion]);

  const [selectedTarifaId, setSelectedTarifaId] = useState<number | null>(() => {
    return tarifaResuelta.tarifa?.id ?? null;
  });
  const [esMontoPersonalizado, setEsMontoPersonalizado] = useState(false);

  // Re-seed del monto sugerido cuando cambia la tarifa resuelta (p.ej. al
  // cambiar la duración en el selector) — salvo que el usuario lo haya
  // editado a mano o seleccionado una franja específica. Mantiene el monto pagado en sync si está "pagada".
  useEffect(() => {
    if (montoTotalTouched || esMontoPersonalizado) return;
    const sugerido = tarifaResuelta.monto.toString();
    setMontoTotal(sugerido);
    setSelectedTarifaId(tarifaResuelta.tarifa?.id ?? null);
    if (estado === 'pagada' && !montoPagadoTouched) {
      setMontoPagado(sugerido);
    }
  }, [tarifaResuelta, montoTotalTouched, esMontoPersonalizado, estado, montoPagadoTouched]);

  function cambiarEstado(nuevo: EstadoInicial): void {
    setEstado(nuevo);
    setMontoPagadoTouched(false);
    setErrors((e) => ({ ...e, monto_pagado: undefined, medio_pago: undefined }));
    if (nuevo === 'pendiente') {
      setMontoPagado('0');
      setMedioPago(null);
      setSelectedCuentaId(null);
    } else if (nuevo === 'senada') {
      setMontoPagado('');
      const def = cuentasActivas.find((c) => c.tipo === 'efectivo' || c.es_caja_fisica) ?? cuentasActivas[0];
      if (def) {
        setSelectedCuentaId(def.id);
        setMedioPago(
          def.tipo === 'efectivo'
            ? 'efectivo'
            : def.tipo === 'billetera'
              ? 'mp'
              : def.tipo === 'banco'
                ? 'transferencia'
                : 'otro',
        );
      } else {
        setMedioPago((m) =>
          m ?? (depositoObligatorio ? 'transferencia' : 'efectivo'),
        );
      }
    } else if (nuevo === 'pagada') {
      setMontoPagado(montoTotal);
      const def = cuentasActivas.find((c) => c.tipo === 'efectivo' || c.es_caja_fisica) ?? cuentasActivas[0];
      if (def) {
        setSelectedCuentaId(def.id);
        setMedioPago(
          def.tipo === 'efectivo'
            ? 'efectivo'
            : def.tipo === 'billetera'
              ? 'mp'
              : def.tipo === 'banco'
                ? 'transferencia'
                : 'otro',
        );
      } else {
        setMedioPago((m) =>
          m ?? (depositoObligatorio ? 'transferencia' : 'efectivo'),
        );
      }
    }
  }

  function cambiarMontoTotal(nuevo: string): void {
    // Edición manual: a partir de acá no re-seedeamos el monto al cambiar
    // la duración (lo respeta el efecto de arriba).
    setMontoTotalTouched(true);
    setMontoTotal(nuevo);
    // Si estamos en "pagada" y el usuario no editó manualmente el monto
    // pagado, mantenerlo en sync con el total.
    if (estado === 'pagada' && !montoPagadoTouched) {
      setMontoPagado(nuevo);
    }
  }

  function addAcompañante(): void {
    if (acompañantes.length >= MAX_ACOMPAÑANTES) return;
    setAcompañantes((prev) => [...prev, null]);
  }

  function removeAcompañante(idx: number): void {
    setAcompañantes((prev) => prev.filter((_, i) => i !== idx));
  }

  function setAcompañante(
    idx: number,
    value: JugadorSeleccionado | null,
  ): void {
    setAcompañantes((prev) => {
      const next = [...prev];
      next[idx] = value;
      return next;
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrors({});

    // 1. Validar titular en el componente (el schema zod no lo cubre).
    if (!titular || titular.kind !== 'jugador') {
      setErrors({
        titular:
          'Elegí un titular de la lista o creá una ficha nueva con su nombre.',
      });
      return;
    }

    // 1b. Validar la hora de inicio (el input puede quedar vacío).
    if (!/^\d{2}:\d{2}$/.test(hora)) {
      setErrors({ hora: 'Ingresá una hora de inicio válida.' });
      return;
    }

    // 2. Validar el resto con zod.
    const datos = {
      monto_total: montoTotal,
      estado,
      monto_pagado: montoPagado,
      medio_pago: medioPago,
      observaciones: observaciones.trim() === '' ? null : observaciones.trim(),
    };
    const parsed = nuevaReservaCamposSchema.safeParse(datos);
    if (!parsed.success) {
      const fieldErrors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (
          field === 'monto_total' ||
          field === 'estado' ||
          field === 'monto_pagado' ||
          field === 'medio_pago'
        ) {
          fieldErrors[field] = issue.message;
        } else {
          fieldErrors.form = issue.message;
        }
      }
      setErrors(fieldErrors);
      return;
    }

    // 3. Particionar acompañantes en jugadores_ids vs nombres_libres.
    const jugadoresIds: number[] = [];
    const nombresLibres: string[] = [];
    for (const a of acompañantes) {
      if (!a) continue;
      if (a.kind === 'jugador') {
        jugadoresIds.push(a.jugadorId);
      } else if (a.nombre.trim() !== '') {
        nombresLibres.push(a.nombre.trim());
      }
    }

    // 4. Armar input para la RPC. Duración = la elegida por el usuario.
    //    La RPC calcula hora_fin = hora_inicio + duracion_min server-side.
    const input: CrearReservaInput = {
      cancha_id: slot.cancha.id,
      fecha: slot.fecha,
      hora_inicio: normalizarHora(hora),
      duracion_min: duracion,
      jugador_titular_id: titular.jugadorId,
      jugadores_ids: jugadoresIds,
      nombres_libres: nombresLibres,
      tarifa_id: selectedTarifaId,
      monto_total: parsed.data.monto_total,
      monto_pagado: parsed.data.monto_pagado,
      medio_pago: parsed.data.medio_pago,
      estado: parsed.data.estado,
      observaciones: parsed.data.observaciones,
      cuenta_id: parsed.data.monto_pagado > 0 ? selectedCuentaId : null,
    };

    try {
      const reserva = await crearMutation.mutateAsync(input);
      // Marca de auditoría: seña eximida en este turno puntual.
      if (exentaSena) {
        const { error: exentaError } = await supabase
          .from('reservas')
          .update({ exenta_sena: true })
          .eq('id', reserva.id);
        if (exentaError) {
          console.error('No se pudo marcar exenta_sena:', exentaError);
        }
      }
      onDone();
    } catch (err) {
      setErrors({
        form:
          err instanceof Error
            ? err.message
            : 'No pudimos crear la reserva. Probá de nuevo.',
      });
    }
  }

  const isPending = crearMutation.isPending;
  const muestraPago = estado === 'senada' || estado === 'pagada';

  return (
    <>
      <DialogHeader>
        <DialogTitle>Nueva reserva</DialogTitle>
        <DialogDescription>
          {formatearFechaAmigable(slot.fecha)} · {slot.cancha.nombre} ·{' '}
          {formatearHora(hora)} ({duracion} min)
        </DialogDescription>
      </DialogHeader>

      {onCrearClase && (
        <div className="flex items-center justify-between rounded-lg border border-border bg-muted/40 p-1.5">
          <span className="text-xs font-medium text-muted-foreground pl-1">
            ¿Qué deseás agendar en este horario?
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="rounded-md border border-border bg-background px-3 py-1 text-xs font-semibold text-foreground shadow-xs"
            >
              🎾 Reserva / Turno
            </button>
            <button
              type="button"
              onClick={() => {
                onDone();
                onCrearClase({ ...slot, hora: normalizarHora(hora) });
              }}
              className="flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-background hover:text-foreground hover:shadow-xs"
            >
              <GraduationCap className="h-3.5 w-3.5 text-primary" />
              <span>Clase</span>
            </button>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5" noValidate>
        {/* Hora editable: permite inicios intermedios como 16:30 aunque la
            grilla haya abierto el diálogo desde el slot de las 16:00. */}
        <div className="space-y-2">
          <Label className="text-sm font-semibold">Horario del turno</Label>
          <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2 rounded-xl border border-border bg-muted/30 p-3 sm:gap-3 sm:p-4">
            <div className="min-w-0 space-y-1.5">
              <Label
                htmlFor="reserva-hora"
                className="text-xs font-medium text-muted-foreground"
              >
                Desde
              </Label>
              <Input
                id="reserva-hora"
                type="time"
                step={1800}
                value={hora}
                onChange={(e) => setHora(e.target.value)}
                disabled={isPending}
                aria-invalid={errors.hora ? true : undefined}
                className="h-11 bg-background text-base font-semibold tabular-nums"
              />
            </div>
            <ArrowRight
              className="mb-3 h-4 w-4 text-muted-foreground"
              aria-hidden="true"
            />
            <div className="min-w-0 space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                Hasta
              </span>
              <div
                className="flex h-11 items-center rounded-md border border-border bg-background px-3 text-base font-semibold tabular-nums text-foreground"
                role="status"
                aria-label={`Hora de finalización: ${formatearHora(sumarMinutos(hora, duracion))}`}
              >
                {formatearHora(sumarMinutos(hora, duracion))}
              </div>
            </div>
          </div>
          {errors.hora && (
            <p className="text-xs text-destructive">{errors.hora}</p>
          )}
        </div>

        {/* Duración (si la franja ofrece >1, el usuario elige; si ofrece
            una, queda fija en ésa). */}
         <div className="space-y-2">
          <Label>Duración</Label>
          <div className="flex flex-wrap gap-1.5">
            {allowedDurations.map((min) => (
              <button
                key={min}
                type="button"
                onClick={() => setDuracion(min)}
                disabled={isPending}
                aria-pressed={duracion === min}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-xs font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                  duracion === min
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-foreground hover:bg-muted',
                )}
              >
                {min} min
              </button>
            ))}
          </div>
          {allowedDurations.length === 1 && (
            <p className="text-[11px] text-muted-foreground">
              Esta franja permite turnos de {allowedDurations[0]} min.
            </p>
          )}
        </div>

        {/* Titular */}
        <div className="space-y-2">
          <Label htmlFor="reserva-titular">Titular</Label>
          <JugadorAutocomplete
            id="reserva-titular"
            value={titular}
            onChange={setTitular}
            permitirNombreLibre={false}
            autoFocus
            disabled={isPending}
            placeholder="Empezá a escribir el nombre…"
            aria-label="Titular de la reserva"
          />
          {errors.titular && (
            <p className="text-xs text-destructive">{errors.titular}</p>
          )}
        </div>

        {/* Acompañantes */}
        {acompañantes.length > 0 && (
          <div className="space-y-2">
            <Label>Acompañantes</Label>
            {acompañantes.map((a, idx) => (
              <div key={idx} className="flex items-start gap-2">
                <div className="flex-1">
                  <JugadorAutocomplete
                    value={a}
                    onChange={(v) => setAcompañante(idx, v)}
                    permitirNombreLibre
                    disabled={isPending}
                    placeholder={`Acompañante ${idx + 1}`}
                    aria-label={`Acompañante ${idx + 1}`}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => removeAcompañante(idx)}
                  disabled={isPending}
                  aria-label={`Quitar acompañante ${idx + 1}`}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>
        )}
        {acompañantes.length < MAX_ACOMPAÑANTES && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={addAcompañante}
            disabled={isPending}
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
            Agregar acompañante
          </Button>
        )}

        {/* Franja horaria y Monto */}
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-semibold text-foreground">Franja horaria / Tarifa</Label>
            {puedeConfigurarFranjas && (
              <Link
                to="/app/configuracion/tarifas"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] text-primary hover:underline inline-flex items-center gap-1 font-medium"
              >
                Configurar franjas <ExternalLink className="h-3 w-3" />
              </Link>
            )}
          </div>

          {/* Opciones de franjas activas y vigentes del club */}
          {franjasDisponibles.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                {franjasDisponibles.map((t) => {
                  const isSugerida = tarifaResuelta.tarifa?.id === t.id;
                  const isSelected = selectedTarifaId === t.id && !esMontoPersonalizado;

                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setSelectedTarifaId(t.id);
                        setEsMontoPersonalizado(false);
                        setMontoTotal(t.monto.toString());
                        setMontoTotalTouched(true);
                      }}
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
                      {isSugerida && (
                        <span className={cn('rounded px-1 py-0.2 text-[9px] uppercase font-semibold tracking-wider', isSelected ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-primary/10 text-primary')}>
                          Sugerida
                        </span>
                      )}
                    </button>
                  );
                })}

                <button
                  type="button"
                  onClick={() => {
                    setEsMontoPersonalizado(true);
                  }}
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                    esMontoPersonalizado
                      ? 'border-primary bg-primary text-primary-foreground shadow-sm font-semibold'
                      : 'border-border bg-background text-foreground hover:bg-muted',
                  )}
                >
                  Personalizado
                </button>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Sin tarifas configuradas para este horario. Podés ingresar el monto manualmente.
            </p>
          )}

          <div className="pt-1 space-y-1">
            <Label htmlFor="reserva-monto" className="text-xs text-muted-foreground">
              Monto a cobrar por el turno ($)
            </Label>
            <Input
              id="reserva-monto"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={montoTotal}
              onChange={(e) => {
                cambiarMontoTotal(e.target.value);
                setEsMontoPersonalizado(true);
              }}
              disabled={isPending}
              aria-invalid={errors.monto_total ? true : undefined}
              placeholder="0.00"
              className="h-8 text-sm font-semibold tabular-nums"
            />
            {errors.monto_total && (
              <p className="text-xs text-destructive">{errors.monto_total}</p>
            )}
          </div>
        </div>

        {/* Seña por cancha (0214): aviso + exención por turno */}
        {canchaPideSena && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            <input
              id="reserva-exenta-sena"
              type="checkbox"
              checked={exentaSena}
              onChange={(e) => {
                const v = e.target.checked;
                setExentaSena(v);
                if (v) cambiarEstado('pendiente');
              }}
              disabled={isPending}
              className="mt-0.5 h-3.5 w-3.5 rounded border-input"
            />
            <Label
              htmlFor="reserva-exenta-sena"
              className="cursor-pointer text-xs font-normal leading-relaxed"
            >
              <strong>Esta cancha requiere seña.</strong>{' '}
              {exentaSena
                ? 'Seña eximida en este turno — queda registrado y no afecta futuros alquileres.'
                : 'Si querés cobrarla, elegí estado "Señado" o "Pagado". Si no, marcá la casilla para eximirla solo acá.'}
            </Label>
          </div>
        )}
        {canchaSinSena && (
          <p className="text-[11px] text-muted-foreground">
            Esta cancha no cobra seña en reservas desde la app.
          </p>
        )}

        {/* Estado */}
        <div className="space-y-2">
          <Label>Estado</Label>
          <div className="flex flex-wrap gap-1.5">
                {ESTADOS_INICIALES.map((e) => (
              <button
                key={e}
                type="button"
                    onClick={() => cambiarEstado(e)}
                    disabled={isPending || (depositoObligatorio && e === 'pendiente')}
                aria-pressed={estado === e}
                className={cn(
                  'rounded-md border px-3 py-1.5 text-xs font-medium transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                  estado === e
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-foreground hover:bg-muted',
                )}
                  >
                    {ESTADO_LABEL[e]}
                  </button>
            ))}
          </div>
        </div>

        {/* Pago (sólo si señado o pagado) */}
        {muestraPago && (
          <div className="space-y-4 rounded-md border border-border bg-muted/20 p-3">
            <div className="space-y-2">
              <Label htmlFor="reserva-monto-pagado">Monto pagado</Label>
              <Input
                id="reserva-monto-pagado"
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0"
                value={montoPagado}
                onChange={(e) => {
                  setMontoPagado(e.target.value);
                  setMontoPagadoTouched(true);
                }}
                disabled={isPending}
                aria-invalid={errors.monto_pagado ? true : undefined}
                placeholder={estado === 'senada' ? 'Lo que cobraste de seña' : montoTotal}
              />
              {errors.monto_pagado && (
                <p className="text-xs text-destructive">{errors.monto_pagado}</p>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label>Cuenta / Medio de cobro</Label>
                {selectedCuentaId && (
                  <span className="text-[11px] text-muted-foreground">
                    Destino:{' '}
                    <strong className="text-foreground">
                      {cuentasActivas.find((c) => c.id === selectedCuentaId)?.nombre}
                    </strong>
                  </span>
                )}
              </div>

              {cuentasActivas.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {cuentasActivas.map((c) => {
                    const isSelected = selectedCuentaId === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setSelectedCuentaId(c.id);
                          setMedioPago(
                            c.tipo === 'efectivo'
                              ? 'efectivo'
                              : c.tipo === 'billetera'
                                ? 'mp'
                                : c.tipo === 'banco'
                                  ? 'transferencia'
                                  : 'otro',
                          );
                        }}
                        disabled={isPending}
                        aria-pressed={isSelected}
                        className={cn(
                          'rounded-md border px-2.5 py-1.5 text-xs font-medium transition-all flex items-center gap-1.5',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                          'disabled:cursor-not-allowed disabled:opacity-50',
                          isSelected
                            ? 'border-primary bg-primary text-primary-foreground font-semibold shadow-xs'
                            : 'border-border bg-background text-foreground hover:bg-muted',
                        )}
                      >
                        <span>{c.nombre}</span>
                        {c.tipo !== 'efectivo' && (
                          <span
                            className={cn(
                              'text-[9px] px-1 py-0.5 rounded font-normal uppercase tracking-wider',
                              isSelected
                                ? 'bg-primary-foreground/20 text-primary-foreground'
                                : 'bg-muted text-muted-foreground',
                            )}
                          >
                            {c.tipo === 'billetera' ? 'MP' : c.tipo === 'banco' ? 'Banco' : 'Otro'}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {mediosPagoDisponibles.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMedioPago(m)}
                      disabled={isPending}
                      aria-pressed={medioPago === m}
                      className={cn(
                        'rounded-md border px-3 py-1.5 text-xs font-medium transition-colors',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                        'disabled:cursor-not-allowed disabled:opacity-50',
                        medioPago === m
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-background text-foreground hover:bg-muted',
                      )}
                    >
                      {MEDIO_PAGO_LABEL[m]}
                    </button>
                  ))}
                </div>
              )}
              {errors.medio_pago && (
                <p className="text-xs text-destructive">{errors.medio_pago}</p>
              )}
            </div>
            {club && (medioPago === 'transferencia' || cuentasActivas.find((c) => c.id === selectedCuentaId)?.tipo === 'banco') && (
              (() => {
                const depositoCfg = club.config?.deposito as
                  | Record<string, unknown>
                  | undefined;
                const alias =
                  club.cbu_alias ??
                  (depositoCfg?.transferencia_alias as string | undefined) ??
                  null;
                const banco = club.nombre_banco ?? null;
                if (!alias && !banco) return null;
                return (
                  <div className="rounded-md border border-primary/20 bg-primary/5 p-3 text-sm space-y-1">
                    <div className="font-semibold text-xs text-primary uppercase tracking-wider">
                      Datos bancarios del club para transferir
                    </div>
                    {banco && (
                      <div className="text-xs text-muted-foreground">
                        Banco / Billetera: <strong className="text-foreground">{banco}</strong>
                      </div>
                    )}
                    {alias && (
                      <div className="text-xs text-muted-foreground">
                        CBU / Alias: <strong className="text-foreground select-all">{alias}</strong>
                      </div>
                    )}
                    {alias && (
                      <div className="pt-1">
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(alias);
                          }}
                        >
                          Copiar CBU/Alias
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })()
            )}
          </div>
        )}

        {/* Observaciones */}
        <div className="space-y-2">
          <Label htmlFor="reserva-obs">Observaciones (opcional)</Label>
          <Input
            id="reserva-obs"
            type="text"
            value={observaciones}
            onChange={(e) => setObservaciones(e.target.value)}
            disabled={isPending}
            maxLength={500}
            placeholder="Notas internas del turno…"
          />
        </div>

        {errors.form && (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
          >
            {errors.form}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onDone}
            disabled={isPending}
          >
            Cancelar
          </Button>
          <Button type="submit" disabled={isPending}>
            {isPending ? 'Creando…' : 'Crear reserva'}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
