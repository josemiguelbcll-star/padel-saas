import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Clock,
  Info,
  Lock,
  Pencil,
  Plus,
  RotateCcw,
  Star,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { getPermiso } from '@/lib/permisos';
import {
  JugadorAutocomplete,
  type JugadorSeleccionado,
} from './JugadorAutocomplete';
import {
  useActualizarPersonaTurno,
  useAgregarPersonaTurno,
  useCambiarTitularReserva,
  useQuitarPersonaTurno,
  useReservaJugadores,
  type ReservaJugadorConNombre,
} from './hooks/useReservaJugadores';
import { useReservaConsumos } from './hooks/useReservaConsumos';
import {
  useCajasCerradasDePagos,
  useReservaPagos,
} from './hooks/useReservaPagos';
import { useCobrarPersonaTurno } from './hooks/useCobrarPersonaTurno';
import { useEliminarPagoReserva } from './hooks/useEliminarPagoReserva';
import { useCorregirMontoPagoReserva } from './hooks/useCorregirMontoPagoReserva';
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import { useSession } from '@/features/auth';
import {
  calcularDesgloseCuenta,
  calcularSaldosPersonas,
  type DesgloseCuenta,
  type SaldoPersona,
} from './utils/cuentaTurno';
import type { EstadoReserva, MedioPago, ReservaPago } from '@/types/database';

// ─────────────────────────────────────────────────────────────────────
// Constantes y helpers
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

function mapCuentaToMedioPago(tipo: string): MedioPago {
  if (tipo === 'efectivo') return 'efectivo';
  if (tipo === 'billetera') return 'mp';
  if (tipo === 'banco') return 'transferencia';
  return 'otro';
}

const MEDIOS_PAGO_LIST: readonly MedioPago[] = [
  'efectivo',
  'transferencia',
  'mp',
  'tarjeta',
  'otro',
] as const;

const MEDIO_PAGO_LABEL: Record<MedioPago, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  mp: 'Mercado Pago',
  tarjeta: 'Tarjeta',
  otro: 'Otro',
  cuenta_corriente: 'Cuenta Corriente',
  mixto: 'Mixto',
};

/**
 * Inicial visible del nombre para el avatar. Solo el primer carácter en
 * mayúscula. Si la persona es anónima (sin label de nombre), retorna
 * null y el avatar renderiza un ícono User.
 */
function getInicial(label: string | null): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (trimmed === '') return null;
  return trimmed.charAt(0).toUpperCase();
}

// Tokens de color reutilizados. Los del codebase
// (--estado-pagada, --estado-senada) cumplen el rol de success/warning.
// Para variantes con opacidad, usamos inline style con hsl(var(...) / X)
// (mismo patrón validado para evitar el bug de cache de Tailwind con
// utilidades dinámicas).
const COLOR_OK = 'hsl(var(--estado-pagada))';
const COLOR_OK_BG = 'hsl(var(--estado-pagada) / 0.08)';
const COLOR_OK_BG_AVATAR = 'hsl(var(--estado-pagada) / 0.15)';
const COLOR_WARN = 'hsl(var(--estado-senada))';
const COLOR_WARN_BG = 'hsl(var(--estado-senada) / 0.08)';
const COLOR_WARN_BG_AVATAR = 'hsl(var(--estado-senada) / 0.15)';

// ─────────────────────────────────────────────────────────────────────
// Componente principal
// ─────────────────────────────────────────────────────────────────────

interface PersonasTurnoSectionProps {
  reservaId: number;
  montoAlquiler: number;
  fecha: string;
  estadoReserva: EstadoReserva;
}

/**
 * Sección "Personas del turno" del DetalleReservaDialog. Combina:
 *   - Paso 1b: gestión de personas (agregar/quitar/vincular ficha).
 *   - Paso 3: cálculo de la división.
 *   - Paso 4: cobro por persona con desglose alquiler/buffet.
 *
 * Lenguaje visual: cada persona es una tarjeta-fila con borde izquierdo
 * de color que comunica el estado de un vistazo:
 *   - ámbar = debe (incluido el caso pago_parcial, porque la acción
 *             pendiente es cobrar — la nota verde discreta "ya pagó $X"
 *             aclara que ya entregó algo).
 *   - verde = saldada (pagó todo).
 *
 * Una barra de progreso arriba reemplaza el texto "Cobrado X de Y";
 * el hint con el cálculo (alquiler ÷ N) está oculto detrás de un
 * toggle "¿Cómo se calcula?".
 *
 * Lógica intacta del paso 4: cobro server-side con monto_esperado,
 * detección de reserva legacy pagada, GREATEST(0, ...) para "pagó de
 * más" sin crédito.
 */
interface PersonasTurnoSectionProps {
  reservaId: number;
  montoAlquiler: number;
  fecha: string;
  estadoReserva: EstadoReserva;
  readOnly?: boolean;
}

export function PersonasTurnoSection({
  reservaId,
  montoAlquiler,
  fecha,
  estadoReserva,
  readOnly,
}: PersonasTurnoSectionProps) {
  const jugadoresQuery = useReservaJugadores(reservaId);
  const consumosQuery = useReservaConsumos(reservaId);
  const pagosQuery = useReservaPagos(reservaId);
  const agregar = useAgregarPersonaTurno();
  const actualizar = useActualizarPersonaTurno();
  const quitar = useQuitarPersonaTurno();
  const cambiarTitular = useCambiarTitularReserva();
  const cobrar = useCobrarPersonaTurno();
  const eliminarPago = useEliminarPagoReserva();
  const corregirMontoPago = useCorregirMontoPagoReserva();

  const [error, setError] = useState<string | null>(null);
  const [showAgregar, setShowAgregar] = useState(false);
  const [reloadKeyAgregar, setReloadKeyAgregar] = useState(0);
  const [vinculandoId, setVinculandoId] = useState<number | null>(null);
  const [cobrandoId, setCobrandoId] = useState<number | null>(null);
  const [cambiandoTitularId, setCambiandoTitularId] = useState<number | null>(null);
  const [showDesglose, setShowDesglose] = useState(false);

  const anyPending =
    agregar.isPending ||
    actualizar.isPending ||
    quitar.isPending ||
    cambiarTitular.isPending ||
    cobrar.isPending ||
    eliminarPago.isPending ||
    corregirMontoPago.isPending;

  const personas = useMemo<ReservaJugadorConNombre[]>(
    () => jugadoresQuery.data ?? [],
    [jugadoresQuery.data],
  );
  const jugadores = useMemo(
    () => personas.filter((p) => p.tipo === 'jugador'),
    [personas],
  );
  const invitados = useMemo(
    () => personas.filter((p) => p.tipo === 'invitado'),
    [personas],
  );

  // Dos bolsas de consumo grupal, separadas por tipo_reparto (0015).
  // Excluimos consumos individuales asignados a una persona puntual (reserva_jugador_id NOT NULL),
  // que se suman únicamente al saldo de esa persona.
  const totalConsumosPartido = useMemo(
    () =>
      (consumosQuery.data ?? [])
        .filter((c) => c.tipo_reparto === 'partido' && c.reserva_jugador_id == null)
        .reduce((sum, c) => sum + c.subtotal, 0),
    [consumosQuery.data],
  );
  const totalConsumosGeneral = useMemo(
    () =>
      (consumosQuery.data ?? [])
        .filter((c) =>
          c.tipo_reparto === 'general' &&
          c.reserva_jugador_id == null &&
          (c.reserva_jugadores_ids?.length ?? 0) === 0,
        )
        .reduce((sum, c) => sum + c.subtotal, 0),
    [consumosQuery.data],
  );
  const totalConsumosSeleccionados = useMemo(
    () =>
      (consumosQuery.data ?? [])
        .filter((c) => (c.reserva_jugadores_ids?.length ?? 0) > 1)
        .reduce((sum, c) => sum + c.subtotal, 0),
    [consumosQuery.data],
  );

  const jugadoresSinFija = useMemo(
    () => personas.filter((p) => p.tipo === 'jugador' && p.cuota_fija == null),
    [personas],
  );
  const totalAlquilerFijado = useMemo(
    () =>
      personas
        .filter((p) => p.tipo === 'jugador' && p.cuota_fija != null)
        .reduce((sum, p) => sum + Math.min(Number(p.cuota_fija), montoAlquiler), 0),
    [personas, montoAlquiler],
  );

  const desglose = useMemo<DesgloseCuenta>(
    () =>
      calcularDesgloseCuenta({
        montoAlquiler,
        cantidadJugadores: jugadores.length,
        totalConsumosPartido,
        totalConsumosGeneral,
        totalConsumosSeleccionados,
        cantidadPersonas: personas.length,
        alquilerFijado: totalAlquilerFijado,
        cantidadJugadoresSinFija: jugadoresSinFija.length,
      }),
    [
      montoAlquiler,
      jugadores.length,
      totalConsumosPartido,
      totalConsumosGeneral,
      totalConsumosSeleccionados,
      personas.length,
      totalAlquilerFijado,
      jugadoresSinFija.length,
    ],
  );

  const pagos = useMemo(() => pagosQuery.data ?? [], [pagosQuery.data]);

  const saldosPorPersona = useMemo<Map<number, SaldoPersona>>(() => {
    const saldos = calcularSaldosPersonas({
      personas: personas.map((p) => ({
        id: p.id,
        tipo: p.tipo,
        es_titular: p.es_titular,
        cuota_fija: p.cuota_fija,
      })),
      pagos: pagos.map((p) => ({
        reserva_jugador_id: p.reserva_jugador_id,
        monto_alquiler: p.monto_alquiler,
        monto_consumo: p.monto_consumo,
        creado_en: p.fecha_hora,
      })),
      consumos: (consumosQuery.data ?? []).map((c) => ({
        subtotal: Number(c.subtotal),
        tipo_reparto: c.tipo_reparto,
        creado_en: c.fecha_hora,
        reserva_jugador_id: c.reserva_jugador_id,
        reserva_jugadores_ids: c.reserva_jugadores_ids,
      })),
      montoAlquiler,
    });
    const map = new Map<number, SaldoPersona>();
    for (const s of saldos) map.set(s.reservaJugadorId, s);
    return map;
  }, [personas, pagos, consumosQuery.data, montoAlquiler]);

  const totalACobrar = useMemo(() => {
    let sum = 0;
    for (const s of saldosPorPersona.values()) sum += s.parteTotal;
    return sum;
  }, [saldosPorPersona]);

  const totalCobrado = useMemo(() => {
    let sum = 0;
    for (const s of saldosPorPersona.values()) sum += s.yaPagadoTotal;
    return sum;
  }, [saldosPorPersona]);

  const globalRestante = Math.max(0, totalACobrar - totalCobrado);

  const personasQueDeben = useMemo(() => {
    let count = 0;
    for (const s of saldosPorPersona.values()) {
      if (s.saldo > 0) count++;
    }
    return count;
  }, [saldosPorPersona]);

  const personasQuePagaron = useMemo(() => {
    let count = 0;
    for (const s of saldosPorPersona.values()) {
      if (s.parteTotal > 0 && s.saldo === 0) count++;
    }
    return count;
  }, [saldosPorPersona]);

  const esLegacyPagada = useMemo<boolean>(() => {
    if (estadoReserva !== 'pagada') return false;
    const titular = personas.find((p) => p.es_titular);
    if (!titular) return false;
    const algunPagoNoEsDelTitular = pagos.some(
      (p) =>
        p.reserva_jugador_id !== null &&
        p.reserva_jugador_id !== titular.id,
    );
    return !algunPagoNoEsDelTitular;
  }, [estadoReserva, personas, pagos]);

  const cobrosBloqueados = estadoReserva === 'cancelada' || esLegacyPagada;

  // ─────────────────────────────────────────────────────────────────
  // Handlers — INTACTOS, sólo cambia la presentación
  // ─────────────────────────────────────────────────────────────────

  async function handleAgregarPorAutocomplete(
    value: JugadorSeleccionado | null,
  ): Promise<void> {
    if (!value) return;
    setError(null);
    try {
      if (value.kind === 'jugador') {
        await agregar.mutateAsync({
          reserva_id: reservaId,
          tipo: 'jugador',
          jugador_id: value.jugadorId,
        });
      } else {
        await agregar.mutateAsync({
          reserva_id: reservaId,
          tipo: 'jugador',
          nombre_libre: value.nombre,
        });
      }
      setReloadKeyAgregar((k) => k + 1);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos agregar al jugador.',
      );
    }
  }

  async function handleAgregarAnonimo(): Promise<void> {
    setError(null);
    try {
      await agregar.mutateAsync({ reserva_id: reservaId, tipo: 'jugador' });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos agregar al jugador anónimo.',
      );
    }
  }

  async function handleAgregarInvitado(): Promise<void> {
    setError(null);
    try {
      await agregar.mutateAsync({ reserva_id: reservaId, tipo: 'invitado' });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos agregar al invitado.',
      );
    }
  }

  async function handleVincular(
    rowId: number,
    value: JugadorSeleccionado | null,
  ): Promise<void> {
    if (!value || value.kind !== 'jugador') return;
    setError(null);
    try {
      await actualizar.mutateAsync({
        id: rowId,
        reserva_id: reservaId,
        changes: { jugador_id: value.jugadorId, nombre_libre: null },
      });
      setVinculandoId(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos vincular la ficha.',
      );
    }
  }

  async function handleCambiarTitular(
    value: JugadorSeleccionado | null,
  ): Promise<void> {
    if (!value) return;
    setError(null);
    try {
      await cambiarTitular.mutateAsync({
        reserva_id: reservaId,
        fecha,
        jugador_id: value.kind === 'jugador' ? value.jugadorId : null,
        nombre_libre: value.kind === 'libre' ? value.nombre : null,
      });
      setCambiandoTitularId(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos cambiar el titular.',
      );
    }
  }

  async function handleQuitar(rowId: number): Promise<void> {
    setError(null);
    try {
      await quitar.mutateAsync({ id: rowId, reserva_id: reservaId });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos quitar a la persona.',
      );
    }
  }

  async function handleConfirmarCobro(
    saldo: SaldoPersona,
    medio: MedioPago,
    obs: string | null,
    monto: number,
    nombreInvitado: string | null,
    darPorSaldado?: boolean,
    cuentaId?: number | null,
  ): Promise<void> {
    setError(null);
    if (saldo.tipo === 'invitado' && nombreInvitado) {
      try {
        await actualizar.mutateAsync({
          id: saldo.reservaJugadorId,
          reserva_id: reservaId,
          changes: { nombre_libre: nombreInvitado },
        });
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'No pudimos guardar el nombre del invitado.',
        );
        return;
      }
    }
    try {
      await cobrar.mutateAsync({
        reserva_jugador_id: saldo.reservaJugadorId,
        reserva_id: reservaId,
        fecha,
        medio_pago: medio,
        cuenta_id: cuentaId ?? undefined,
        observaciones: obs,
        monto_esperado: saldo.saldo,
        monto,
      });

      if (darPorSaldado) {
        const nuevoTotal = saldo.yaPagadoTotal + monto;
        await actualizar.mutateAsync({
          id: saldo.reservaJugadorId,
          reserva_id: reservaId,
          changes: { cuota_fija: nuevoTotal },
        });
      }

      setCobrandoId(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos registrar el cobro.',
      );
    }
  }

  async function handleDarPorSaldado(personaId: number, yaPagado: number): Promise<void> {
    setError(null);
    try {
      await actualizar.mutateAsync({
        id: personaId,
        reserva_id: reservaId,
        changes: { cuota_fija: yaPagado },
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos redistribuir el saldo.',
      );
    }
  }

  async function handleRestaurarReparto(personaId: number): Promise<void> {
    setError(null);
    try {
      await actualizar.mutateAsync({
        id: personaId,
        reserva_id: reservaId,
        changes: { cuota_fija: null },
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos restaurar el reparto.',
      );
    }
  }

  async function handleCorregirMonto(
    pagoId: number,
    montoNuevo: number,
    motivo?: string,
  ): Promise<void> {
    setError(null);
    try {
      await corregirMontoPago.mutateAsync({
        pagoId,
        reservaId,
        fechaReserva: fecha,
        montoNuevo,
        motivo,
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos corregir el monto del pago.',
      );
    }
  }

  async function handleEliminarPago(pagoId: number, motivo?: string): Promise<void> {
    setError(null);
    try {
      await eliminarPago.mutateAsync({
        pagoId,
        reservaId,
        fechaReserva: fecha,
        motivo,
      });
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos eliminar el pago.',
      );
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────

  if (jugadoresQuery.isLoading) {
    return (
      <section className="space-y-2">
        <Label>Personas del turno</Label>
        <div className="h-20 animate-pulse rounded-md border border-border bg-muted/40" />
      </section>
    );
  }

  if (jugadoresQuery.error) {
    return (
      <section className="space-y-2">
        <Label>Personas del turno</Label>
        <p className="text-xs text-destructive" role="alert">
          {jugadoresQuery.error.message}
        </p>
      </section>
    );
  }

  const turnoSaldado =
    totalACobrar > 0 && personasQueDeben === 0 && !esLegacyPagada;

  const muestraToggleCalculo =
    !esLegacyPagada &&
    (desglose.parteAlquilerPorJugador > 0 ||
      desglose.parteConsumoPartidoPorJugador > 0 ||
      desglose.parteConsumoGeneralPorPersona > 0 ||
      desglose.totalConsumosSeleccionados > 0);

  return (
    <section className="space-y-3">
      {/* Header + toggle del cálculo */}
      <div className="flex items-center justify-between">
        <Label>Personas del turno</Label>
        {muestraToggleCalculo && (
          <button
            type="button"
            onClick={() => setShowDesglose((v) => !v)}
            className="inline-flex items-center gap-1 rounded text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-expanded={showDesglose}
          >
            <Info className="h-3 w-3" aria-hidden="true" />
            {showDesglose ? 'Ocultar cálculo' : '¿Cómo se calcula?'}
          </button>
        )}
      </div>

      {/* Hint del cálculo (colapsable) */}
      {showDesglose && !esLegacyPagada && <DesgloseHint desglose={desglose} />}

      {/* Banner legacy */}
      {esLegacyPagada && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground"
          style={{ backgroundColor: 'hsl(var(--muted) / 0.4)' }}
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>
            Turno pagado en modelo anterior — sin desglose por persona. La
            gestión de personas (agregar/quitar/vincular) sigue disponible.
          </span>
        </div>
      )}

      {/* Barra de progreso del cobro */}
      {!esLegacyPagada && totalACobrar > 0 && (
        <BarraProgreso
          totalACobrar={totalACobrar}
          totalCobrado={totalCobrado}
          personasQuePagaron={personasQuePagaron}
          personasQueDeben={personasQueDeben}
          turnoSaldado={turnoSaldado}
        />
      )}

      {/* ── Jugadores ─────────────────────────────────────────────── */}
      <div className="space-y-1.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Jugadores ({jugadores.length})
        </h4>

        {jugadores.length === 0 ? (
          <p className="text-xs text-muted-foreground">Sin jugadores cargados.</p>
        ) : (
          <ul className="space-y-2">
            {jugadores.map((j, idx) => {
              const saldo = saldosPorPersona.get(j.id);
              // Los pagos sin reserva_jugador_id (huérfanos o grupales) ya los
              // atribuye al titular calcularSaldosPersonas; acá los mostramos
              // también en su lista para que se puedan corregir/eliminar.
              const pagosPropios = pagos.filter(
                (p) =>
                  p.reserva_jugador_id === j.id ||
                  (j.es_titular === true && p.reserva_jugador_id == null),
              );
              return (
                <JugadorCard
                  key={j.id}
                  persona={j}
                  numero={idx + 1}
                  saldo={saldo}
                  pagosPropios={pagosPropios}
                  onEliminarPago={handleEliminarPago}
                  onCorregirMonto={handleCorregirMonto}
                  globalRestante={globalRestante}
                  cobrosBloqueados={cobrosBloqueados}
                  vinculandoActivo={vinculandoId === j.id}
                  cobrandoActivo={cobrandoId === j.id}
                  onPedirVincular={() => {
                    setError(null);
                    setVinculandoId(j.id);
                    setCobrandoId(null);
                  }}
                  onCancelarVincular={() => setVinculandoId(null)}
                  onVincular={(v) => handleVincular(j.id, v)}
                  onPedirCobrar={() => {
                    setError(null);
                    setCobrandoId(j.id);
                    setVinculandoId(null);
                  }}
                  onCancelarCobrar={() => setCobrandoId(null)}
                  onConfirmarCobro={handleConfirmarCobro}
                  onDarPorSaldado={(yaPagado) => handleDarPorSaldado(j.id, yaPagado)}
                  onRestaurarReparto={() => handleRestaurarReparto(j.id)}
                  onQuitar={() => handleQuitar(j.id)}
                  cambiandoTitularActivo={cambiandoTitularId === j.id}
                  onPedirCambiarTitular={() => {
                    setError(null);
                    setCambiandoTitularId(j.id);
                    setVinculandoId(null);
                    setCobrandoId(null);
                  }}
                  onCancelarCambiarTitular={() => setCambiandoTitularId(null)}
                  onSeleccionarTitular={handleCambiarTitular}
                  disabled={anyPending}
                  readOnly={readOnly}
                />
              );
            })}
          </ul>
        )}
      </div>

      {/* ── Invitados (sólo si hay) ────────────────────────────────── */}
      {invitados.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Invitados ({invitados.length})
          </h4>
          <ul className="space-y-1.5">
            {invitados.map((inv, idx) => {
              const saldo = saldosPorPersona.get(inv.id);
              const pagosPropios = pagos.filter((p) => p.reserva_jugador_id === inv.id);
              return (
                <InvitadoCard
                  key={inv.id}
                  persona={inv}
                  numero={idx + 1}
                  nombreLibre={inv.nombre_libre}
                  saldo={saldo}
                  pagosPropios={pagosPropios}
                  onEliminarPago={handleEliminarPago}
                  onCorregirMonto={handleCorregirMonto}
                  globalRestante={globalRestante}
                  cobrosBloqueados={cobrosBloqueados}
                  cobrandoActivo={cobrandoId === inv.id}
                  onPedirCobrar={() => {
                    setError(null);
                    setCobrandoId(inv.id);
                    setVinculandoId(null);
                  }}
                  onCancelarCobrar={() => setCobrandoId(null)}
                  onConfirmarCobro={handleConfirmarCobro}
                  onDarPorSaldado={(yaPagado) => handleDarPorSaldado(inv.id, yaPagado)}
                  onRestaurarReparto={() => handleRestaurarReparto(inv.id)}
                  onQuitar={() => handleQuitar(inv.id)}
                  disabled={anyPending}
                  readOnly={readOnly}
                />
              );
            })}
          </ul>
        </div>
      )}

      {/* Acciones de agregar — agrupadas y discretas */}
      {showAgregar ? (
        <div className="space-y-2 rounded-md border border-primary/30 bg-background p-2">
          <Label
            htmlFor={`agregar-jugador-${reservaId}`}
            className="text-xs"
          >
            Buscar ficha o tipear un nombre
          </Label>
          <JugadorAutocomplete
            key={`agregar-${reloadKeyAgregar}`}
            id={`agregar-jugador-${reservaId}`}
            value={null}
            onChange={(v) => {
              void handleAgregarPorAutocomplete(v);
            }}
            permitirNombreLibre
            autoFocus
            disabled={agregar.isPending}
            placeholder="Pedro, María… o elegí ficha"
            aria-label="Agregar jugador con nombre o ficha"
          />
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                setShowAgregar(false);
                void handleAgregarAnonimo();
              }}
              disabled={agregar.isPending}
              className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
            >
              o agregar anónimo
            </button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setShowAgregar(false)}
              disabled={agregar.isPending}
            >
              Cerrar
            </Button>
          </div>
        </div>
      ) : !readOnly ? (
        <div className="flex flex-wrap gap-2 rounded-md border border-dashed border-border/70 p-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setError(null);
              setShowAgregar(true);
            }}
            disabled={anyPending}
            className="text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            Jugador
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              void handleAgregarInvitado();
            }}
            disabled={anyPending}
            className="text-xs"
          >
            <Plus className="h-3.5 w-3.5" />
            Invitado
          </Button>
        </div>
      ) : null}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────
// BarraProgreso — visualización del cobro del turno
// ─────────────────────────────────────────────────────────────────────

function BarraProgreso({
  totalACobrar,
  totalCobrado,
  personasQuePagaron,
  personasQueDeben,
  turnoSaldado,
}: {
  totalACobrar: number;
  totalCobrado: number;
  personasQuePagaron: number;
  personasQueDeben: number;
  turnoSaldado: boolean;
}) {
  // Clamp 0..100 — defensivo, no debería pasar de 100.
  const pct =
    totalACobrar > 0
      ? Math.max(
        0,
        Math.min(100, Math.round((totalCobrado / totalACobrar) * 100)),
      )
      : 0;

  return (
    <div className="space-y-1.5 rounded-md border border-border bg-card p-2.5">
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Cobrado ${pct}% del turno`}
      >
        <div
          className="h-full transition-all duration-300"
          style={{ width: `${pct}%`, backgroundColor: COLOR_OK }}
        />
      </div>

      {turnoSaldado ? (
        <div
          className="flex items-center gap-1.5 text-xs font-medium"
          style={{ color: COLOR_OK }}
        >
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          Turno saldado —{' '}
          <span className="tabular-nums">{fmtMoney(totalCobrado)}</span>{' '}
          cobrado.
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
          <span className="text-muted-foreground">
            <span className="font-semibold tabular-nums text-foreground">
              {fmtMoney(totalCobrado)}
            </span>{' '}
            de{' '}
            <span className="tabular-nums">{fmtMoney(totalACobrar)}</span>
          </span>
          {personasQuePagaron > 0 && (
            <span
              className="inline-flex items-center gap-1"
              style={{ color: COLOR_OK }}
            >
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              {personasQuePagaron} pagaron
            </span>
          )}
          {personasQueDeben > 0 && (
            <span
              className="inline-flex items-center gap-1"
              style={{ color: COLOR_WARN }}
            >
              <Clock className="h-3 w-3" aria-hidden="true" />
              {personasQueDeben} deben
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// DesgloseHint — cálculo de las partes (sólo cuando el toggle lo abre)
// ─────────────────────────────────────────────────────────────────────

function DesgloseHint({ desglose }: { desglose: DesgloseCuenta }) {
  const muestraAlquiler = desglose.parteAlquilerPorJugador > 0;
  const muestraConsumosPartido = desglose.parteConsumoPartidoPorJugador > 0;
  const muestraConsumosGeneral = desglose.parteConsumoGeneralPorPersona > 0;
  const muestraConsumosSeleccionados = desglose.totalConsumosSeleccionados > 0;
  if (!muestraAlquiler && !muestraConsumosPartido && !muestraConsumosGeneral && !muestraConsumosSeleccionados) {
    return null;
  }

  // Si sólo hay general (caso común), la palabra "Consumos" alcanza.
  // Si hay ambos, distinguimos "Consumos del partido" vs "Consumos
  // generales" para que se entienda el reparto distinto.
  const distinguirEtiquetas = muestraConsumosPartido && muestraConsumosGeneral;

  return (
    <div className="space-y-0.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
      {muestraAlquiler && (
        <p>
          Alquiler{' '}
          <span className="tabular-nums">
            {fmtMoney(desglose.montoAlquiler)}
          </span>
          {desglose.alquilerFijado !== undefined && desglose.alquilerFijado > 0 && (
            <>
              {' '}- <span className="tabular-nums">{fmtMoney(desglose.alquilerFijado)}</span> fijado
            </>
          )}
          {' '}÷ {desglose.cantidadJugadoresSinFija ?? desglose.cantidadJugadores} ={' '}
          <span className="font-medium tabular-nums text-foreground">
            {fmtMoney(desglose.parteAlquilerPorJugador)}
          </span>{' '}
          por jugador {desglose.alquilerFijado && desglose.alquilerFijado > 0 ? 'restante' : ''}
        </p>
      )}
      {muestraConsumosPartido && (
        <p>
          {distinguirEtiquetas ? 'Consumos del partido' : 'Consumos'}{' '}
          <span className="tabular-nums">
            {fmtMoney(desglose.totalConsumosPartido)}
          </span>{' '}
          ÷ {desglose.cantidadJugadores} ={' '}
          <span className="font-medium tabular-nums text-foreground">
            {fmtMoney(desglose.parteConsumoPartidoPorJugador)}
          </span>{' '}
          por jugador
        </p>
      )}
      {muestraConsumosGeneral && (
        <p>
          {distinguirEtiquetas ? 'Consumos generales' : 'Consumos'}{' '}
          <span className="tabular-nums">
            {fmtMoney(desglose.totalConsumosGeneral)}
          </span>{' '}
          ÷ {desglose.cantidadPersonas} ={' '}
          <span className="font-medium tabular-nums text-foreground">
            {fmtMoney(desglose.parteConsumoGeneralPorPersona)}
          </span>{' '}
          por persona
        </p>
      )}
      {muestraConsumosSeleccionados && (
        <p>
          Consumos divididos entre las personas seleccionadas:{' '}
          <span className="font-medium tabular-nums text-foreground">
            {fmtMoney(desglose.totalConsumosSeleccionados)}
          </span>
        </p>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// PersonaAvatar — circular con inicial / tilde / ícono User
// ─────────────────────────────────────────────────────────────────────

/**
 * Avatar circular. El color refleja el estado de cobro:
 *   - saldada       → verde con ✓
 *   - debe/parcial  → ámbar con inicial (o ícono User si anónimo)
 *   - sin estado    → muted con inicial / ícono User
 */
function PersonaAvatar({
  inicial,
  estado,
  compacta,
}: {
  inicial: string | null;
  estado: 'debe' | 'pago_parcial' | 'saldada' | null;
  compacta?: boolean;
}) {
  const sizeClasses = compacta ? 'h-7 w-7 text-[11px]' : 'h-9 w-9 text-sm';
  const iconClasses = compacta ? 'h-3.5 w-3.5' : 'h-4 w-4';

  if (estado === 'saldada') {
    return (
      <div
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full font-semibold',
          sizeClasses,
        )}
        style={{ backgroundColor: COLOR_OK_BG_AVATAR, color: COLOR_OK }}
        aria-hidden="true"
      >
        <Check className={iconClasses} />
      </div>
    );
  }

  if (estado === 'debe' || estado === 'pago_parcial') {
    return (
      <div
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full font-semibold',
          sizeClasses,
        )}
        style={{ backgroundColor: COLOR_WARN_BG_AVATAR, color: COLOR_WARN }}
        aria-hidden="true"
      >
        {inicial ?? <User className={iconClasses} />}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold text-muted-foreground',
        sizeClasses,
      )}
      aria-hidden="true"
    >
      {inicial ?? <User className={iconClasses} />}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// JugadorCard
// ─────────────────────────────────────────────────────────────────────

interface JugadorCardProps {
  persona: ReservaJugadorConNombre;
  numero: number;
  saldo: SaldoPersona | undefined;
  pagosPropios: ReservaPago[];
  onEliminarPago: (pagoId: number, motivo?: string) => Promise<void>;
  onCorregirMonto: (
    pagoId: number,
    montoNuevo: number,
    motivo?: string,
  ) => Promise<void>;
  globalRestante: number;
  cobrosBloqueados: boolean;
  vinculandoActivo: boolean;
  cobrandoActivo: boolean;
  onPedirVincular: () => void;
  onCancelarVincular: () => void;
  onVincular: (value: JugadorSeleccionado | null) => Promise<void>;
  onPedirCobrar: () => void;
  onCancelarCobrar: () => void;
  onConfirmarCobro: (
    saldo: SaldoPersona,
    medio: MedioPago,
    obs: string | null,
    monto: number,
    nombreInvitado: string | null,
    darPorSaldado?: boolean,
    cuentaId?: number | null,
  ) => Promise<void>;
  onDarPorSaldado: (yaPagado: number) => Promise<void>;
  onRestaurarReparto: () => Promise<void>;
  onQuitar: () => void;
  cambiandoTitularActivo: boolean;
  onPedirCambiarTitular: () => void;
  onCancelarCambiarTitular: () => void;
  onSeleccionarTitular: (value: JugadorSeleccionado | null) => Promise<void>;
  disabled: boolean;
  readOnly?: boolean;
}

function JugadorCard({
  persona,
  numero,
  saldo,
  pagosPropios,
  onEliminarPago,
  onCorregirMonto,
  globalRestante,
  cobrosBloqueados,
  vinculandoActivo,
  cobrandoActivo,
  onPedirVincular,
  onCancelarVincular,
  onVincular,
  onPedirCobrar,
  onCancelarCobrar,
  onConfirmarCobro,
  onDarPorSaldado,
  onRestaurarReparto,
  onQuitar,
  cambiandoTitularActivo,
  onPedirCambiarTitular,
  onCancelarCambiarTitular,
  onSeleccionarTitular,
  disabled,
  readOnly,
}: JugadorCardProps) {
  const esTitular = persona.es_titular;
  const tieneFicha = persona.jugador_id !== null && persona.jugador?.nombre;
  const tieneNombreLibre =
    persona.jugador_id === null && persona.nombre_libre !== null;
  const label = tieneFicha
    ? (persona.jugador?.nombre ?? '—')
    : tieneNombreLibre
      ? (persona.nombre_libre ?? '—')
      : `Jugador ${numero}`;
  const esAnonimo = !tieneFicha && !tieneNombreLibre;
  const inicial = esAnonimo ? null : getInicial(label);
  const puedeAsignarNombre = !esTitular && persona.jugador_id === null;

  const estado = saldo && saldo.parteTotal > 0 ? saldo.estado : null;
  const cardStyle = computarCardStyle(estado);
  const tieneCuotaFija = persona.cuota_fija != null;

  return (
    <li
      className="space-y-2 rounded-md border border-border bg-card p-2.5"
      style={cardStyle}
    >
      <div className="flex items-center gap-2.5">
        <PersonaAvatar inicial={inicial} estado={estado} />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5">
            {esTitular && (
              <Star
                className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-400"
                aria-label="Titular"
              />
            )}
            <span
              className={cn(
                'truncate text-sm font-medium text-foreground',
                esAnonimo && 'italic text-muted-foreground',
              )}
            >
              {label}
            </span>
          </div>

          <ContextoLinea
            saldo={saldo}
            puedeAsignarNombre={puedeAsignarNombre && !readOnly}
            asignandoActivo={vinculandoActivo}
            onPedirAsignar={onPedirVincular}
            disabled={disabled}
          />
        </div>

        <MontoEstado saldo={saldo} />

        <AccionCobrar
          saldo={saldo}
          cobrosBloqueados={cobrosBloqueados || !!readOnly}
          cobrandoActivo={cobrandoActivo}
          disabled={disabled}
          onPedirCobrar={onPedirCobrar}
        />

        {!esTitular && !readOnly && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onQuitar}
            disabled={disabled}
            aria-label={`Quitar a ${label}`}
            className="h-7 w-7 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        )}

        {esTitular && !readOnly && !cambiandoTitularActivo && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onPedirCambiarTitular}
            disabled={disabled}
            aria-label={`Cambiar titular (${label})`}
            title="Cambiar titular de la reserva"
            className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
          >
            <Pencil className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      {/* Mini-form: cambiar titular (RPC 0176 — actualiza la fila
          es_titular in-place, conserva cuota/pagos/repartos) */}
      {cambiandoTitularActivo && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-background p-2">
          <Label className="text-xs">Nuevo titular de la reserva</Label>
          <JugadorAutocomplete
            key={`titular-${persona.id}`}
            id={`titular-${persona.id}`}
            value={null}
            onChange={(v) => {
              void onSeleccionarTitular(v);
            }}
            permitirNombreLibre
            autoFocus
            disabled={disabled}
            placeholder="Buscar ficha o tipear un nombre…"
          />
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancelarCambiarTitular}
              disabled={disabled}
              className="h-7 text-xs"
            >
              Cancelar
            </Button>
          </div>
        </div>
      )}

      {/* Badge de cuota fijada / acción de redistribuir */}
      {tieneCuotaFija ? (
        <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md bg-muted/60 px-2 py-1 text-[11px] text-muted-foreground">
          <span>
            ⚡ Cuota fijada en <strong className="text-foreground">{fmtMoney(persona.cuota_fija!)}</strong> (restante redistribuido)
          </span>
          {!readOnly && (
            <button
              type="button"
              onClick={() => void onRestaurarReparto()}
              disabled={disabled}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline disabled:opacity-50"
            >
              <RotateCcw className="h-3 w-3" />
              Restaurar reparto
            </button>
          )}
        </div>
      ) : (
        !readOnly &&
        saldo &&
        saldo.saldo > 0 &&
        saldo.yaPagadoTotal > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-amber-500/20 bg-amber-500/5 px-2 py-1 text-[11px]">
            <span className="text-muted-foreground">
              Pagó {fmtMoney(saldo.yaPagadoTotal)} de {fmtMoney(saldo.parteTotal)}
            </span>
            <button
              type="button"
              onClick={() => void onDarPorSaldado(saldo.yaPagadoTotal)}
              disabled={disabled}
              className="inline-flex items-center gap-1 font-medium text-amber-600 hover:text-amber-700 hover:underline dark:text-amber-400 disabled:opacity-50"
              title="Dar por saldado a este jugador con lo que ya pagó y redistribuir el saldo restante entre los demás jugadores"
            >
              <ArrowLeftRight className="h-3 w-3" />
              Dar por saldado y redistribuir restante
            </button>
          </div>
        )
      )}

      {/* Mini-form: asignar/vincular ficha */}
      {vinculandoActivo && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-background p-2">
          <Label
            htmlFor={`vincular-${persona.id}`}
            className="text-xs"
          >
            Buscar ficha existente
          </Label>
          <JugadorAutocomplete
            id={`vincular-${persona.id}`}
            value={null}
            onChange={(v) => {
              void onVincular(v);
            }}
            permitirNombreLibre={false}
            autoFocus
            disabled={disabled}
            placeholder="Empezá a escribir…"
            aria-label="Buscar ficha para vincular"
          />
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancelarVincular}
              disabled={disabled}
            >
              Cancelar
            </Button>
          </div>
        </div>
      )}

      {/* Mini-form: cobrar persona */}
      {cobrandoActivo && saldo && saldo.saldo > 0 && (
        <CobrarPersonaInline
          nombre={label}
          saldo={saldo}
          globalRestante={globalRestante}
          nombreLibreActual={persona.nombre_libre}
          cuentaCorriente={persona.jugador?.cuenta_corriente_activa === true}
          onCancelar={onCancelarCobrar}
          onConfirmar={onConfirmarCobro}
          disabled={disabled}
        />
      )}

      {/* Listado de pagos del jugador */}
      <RowPagosPersona
        pagosPropios={pagosPropios}
        onEliminarPago={onEliminarPago}
        onCorregirMonto={onCorregirMonto}
        disabled={disabled}
        readOnly={readOnly}
      />
    </li>
  );
}

// ─────────────────────────────────────────────────────────────────────
// InvitadoCard — más compacta (sólo pagan consumos)
// ─────────────────────────────────────────────────────────────────────

interface InvitadoCardProps {
  persona: ReservaJugadorConNombre;
  numero: number;
  /** nombre_libre actual del invitado (0065) — pre-rellena el campo de nombre. */
  nombreLibre?: string | null;
  saldo: SaldoPersona | undefined;
  pagosPropios: ReservaPago[];
  onEliminarPago: (pagoId: number, motivo?: string) => Promise<void>;
  onCorregirMonto: (
    pagoId: number,
    montoNuevo: number,
    motivo?: string,
  ) => Promise<void>;
  globalRestante: number;
  cobrosBloqueados: boolean;
  cobrandoActivo: boolean;
  onPedirCobrar: () => void;
  onCancelarCobrar: () => void;
  onConfirmarCobro: (
    saldo: SaldoPersona,
    medio: MedioPago,
    obs: string | null,
    monto: number,
    nombreInvitado: string | null,
    darPorSaldado?: boolean,
    cuentaId?: number | null,
  ) => Promise<void>;
  onDarPorSaldado: (yaPagado: number) => Promise<void>;
  onRestaurarReparto: () => Promise<void>;
  onQuitar: () => void;
  disabled: boolean;
  readOnly?: boolean;
}

function InvitadoCard({
  persona,
  numero,
  nombreLibre,
  saldo,
  pagosPropios,
  onEliminarPago,
  onCorregirMonto,
  globalRestante,
  cobrosBloqueados,
  cobrandoActivo,
  onPedirCobrar,
  onCancelarCobrar,
  onConfirmarCobro,
  onDarPorSaldado,
  onRestaurarReparto,
  onQuitar,
  disabled,
  readOnly,
}: InvitadoCardProps) {
  const label = `Invitado ${numero}`;
  const estado = saldo && saldo.parteTotal > 0 ? saldo.estado : null;
  const cardStyle = computarCardStyle(estado);
  const tieneCuotaFija = persona.cuota_fija != null;

  return (
    <li
      className="space-y-1.5 rounded-md border border-border bg-card p-2"
      style={cardStyle}
    >
      <div className="flex items-center gap-2">
        <PersonaAvatar inicial={null} estado={estado} compacta />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-xs italic text-muted-foreground">
            {label}
          </span>
          {saldo && saldo.estado === 'pago_parcial' && (
            <span
              className="truncate text-[10px]"
              style={{ color: COLOR_OK }}
            >
              ya pagó {fmtMoney(saldo.yaPagadoTotal)}
            </span>
          )}
        </div>

        <MontoEstado saldo={saldo} compacta />

        <AccionCobrar
          saldo={saldo}
          cobrosBloqueados={cobrosBloqueados || !!readOnly}
          cobrandoActivo={cobrandoActivo}
          disabled={disabled}
          onPedirCobrar={onPedirCobrar}
          compacta
        />

        {!readOnly && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onQuitar}
            disabled={disabled}
            aria-label={`Quitar ${label}`}
            className="h-7 w-7 shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      {/* Badge de cuota fijada / acción de redistribuir invitado */}
      {tieneCuotaFija ? (
        <div className="flex flex-wrap items-center justify-between gap-1 rounded bg-muted/60 px-2 py-0.5 text-[10px] text-muted-foreground">
          <span>
            ⚡ Cuota fijada en <strong className="text-foreground">{fmtMoney(persona.cuota_fija!)}</strong> (restante redistribuido)
          </span>
          {!readOnly && (
            <button
              type="button"
              onClick={() => void onRestaurarReparto()}
              disabled={disabled}
              className="inline-flex items-center gap-1 font-medium text-primary hover:underline disabled:opacity-50"
            >
              <RotateCcw className="h-2.5 w-2.5" />
              Restaurar
            </button>
          )}
        </div>
      ) : (
        !readOnly &&
        saldo &&
        saldo.saldo > 0 &&
        saldo.yaPagadoTotal > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-1 rounded border border-amber-500/20 bg-amber-500/5 px-2 py-0.5 text-[10px]">
            <span className="text-muted-foreground">
              Pagó {fmtMoney(saldo.yaPagadoTotal)}
            </span>
            <button
              type="button"
              onClick={() => void onDarPorSaldado(saldo.yaPagadoTotal)}
              disabled={disabled}
              className="inline-flex items-center gap-1 font-medium text-amber-600 hover:text-amber-700 hover:underline dark:text-amber-400 disabled:opacity-50"
              title="Dar por saldado y redistribuir consumos restantes"
            >
              <ArrowLeftRight className="h-2.5 w-2.5" />
              Dar por saldado y redistribuir
            </button>
          </div>
        )
      )}

      {cobrandoActivo && saldo && saldo.saldo > 0 && (
        <CobrarPersonaInline
          nombre={label}
          saldo={saldo}
          globalRestante={globalRestante}
          nombreLibreActual={nombreLibre}
          onCancelar={onCancelarCobrar}
          onConfirmar={onConfirmarCobro}
          disabled={disabled}
        />
      )}

      {/* Listado de pagos del invitado */}
      <RowPagosPersona
        pagosPropios={pagosPropios}
        onEliminarPago={onEliminarPago}
        onCorregirMonto={onCorregirMonto}
        disabled={disabled}
        readOnly={readOnly}
      />
    </li>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Sub-componentes compartidos
// ─────────────────────────────────────────────────────────────────────

function computarCardStyle(
  estado: 'debe' | 'pago_parcial' | 'saldada' | null,
): React.CSSProperties {
  if (estado === 'saldada') {
    return {
      borderLeftWidth: '3px',
      borderLeftColor: COLOR_OK,
      backgroundColor: COLOR_OK_BG,
    };
  }
  if (estado === 'debe' || estado === 'pago_parcial') {
    return {
      borderLeftWidth: '3px',
      borderLeftColor: COLOR_WARN,
      backgroundColor: COLOR_WARN_BG,
    };
  }
  return {};
}

/**
 * Línea de contexto debajo del nombre del jugador. Dos casos
 * mutuamente exclusivos:
 *   - Si pago_parcial (pagó algo, debe más): "ya pagó $X" en verde
 *     discreto. UX clara — nunca parece que no pagó nada.
 *   - Si puede asignar nombre (anónimo sin ficha): link "asignar
 *     nombre" (reemplaza el botón "Vincular" anterior).
 */
function ContextoLinea({
  saldo,
  puedeAsignarNombre,
  asignandoActivo,
  onPedirAsignar,
  disabled,
}: {
  saldo: SaldoPersona | undefined;
  puedeAsignarNombre: boolean;
  asignandoActivo: boolean;
  onPedirAsignar: () => void;
  disabled: boolean;
}) {
  const yaPago = saldo?.estado === 'pago_parcial' && saldo.yaPagadoTotal > 0;

  if (yaPago && saldo) {
    return (
      <span className="text-[11px]" style={{ color: COLOR_OK }}>
        ya pagó {fmtMoney(saldo.yaPagadoTotal)}
        {saldo.parteConsumo > 0 && saldo.parteAlquiler > 0 && (
          <span className="text-muted-foreground ml-1">
            ({fmtMoney(saldo.parteAlquiler)} cancha + {fmtMoney(saldo.parteConsumo)} consumo)
          </span>
        )}
      </span>
    );
  }

  if (saldo && saldo.parteConsumo > 0 && saldo.parteAlquiler > 0) {
    return (
      <span className="text-[11px] text-muted-foreground">
        {fmtMoney(saldo.parteAlquiler)} cancha + {fmtMoney(saldo.parteConsumo)} consumo
      </span>
    );
  }

  if (puedeAsignarNombre && !asignandoActivo) {
    return (
      <button
        type="button"
        onClick={onPedirAsignar}
        disabled={disabled}
        className="self-start text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
      >
        asignar nombre
      </button>
    );
  }

  return null;
}

/**
 * Muestra el listado de pagos hechos por esta persona con opción de eliminarlos.
 */
function RowPagosPersona({
  pagosPropios,
  onEliminarPago,
  onCorregirMonto,
  disabled,
  readOnly,
}: {
  pagosPropios: ReservaPago[];
  onEliminarPago: (pagoId: number, motivo?: string) => Promise<void>;
  onCorregirMonto: (
    pagoId: number,
    montoNuevo: number,
    motivo?: string,
  ) => Promise<void>;
  disabled: boolean;
  readOnly?: boolean;
}) {
  const { user } = useSession();
  const cuentasQuery = useCuentas();
  const cuentas = cuentasQuery.data ?? [];
  const cajasCerradas = useCajasCerradasDePagos(pagosPropios);
  const [confirmingPagoId, setConfirmingPagoId] = useState<number | null>(null);
  const [motivo, setMotivo] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [editandoPagoId, setEditandoPagoId] = useState<number | null>(null);
  const [montoEditStr, setMontoEditStr] = useState('');

  if (pagosPropios.length === 0) return null;

  function cancelar() {
    setConfirmingPagoId(null);
    setEditandoPagoId(null);
    setMontoEditStr('');
    setMotivo('');
    setLocalError(null);
  }

  function confirmarCorreccionMonto(p: ReservaPago, cajaCerrada: boolean): void {
    const monto = parseFloat(montoEditStr.replace(',', '.'));
    if (isNaN(monto) || monto <= 0) {
      setLocalError('Ingresá un monto mayor a cero.');
      return;
    }
    if (cajaCerrada && motivo.trim() === '') {
      setLocalError('Indicá el motivo de la corrección.');
      return;
    }
    void onCorregirMonto(
      p.id,
      monto,
      cajaCerrada ? motivo.trim() : undefined,
    ).then(() => cancelar());
  }

  return (
    <div className="mt-1 space-y-1">
      {pagosPropios.map((p) => {
        const isConfirming = confirmingPagoId === p.id;
        const isEditing = editandoPagoId === p.id;
        // Cobro que ya entró a una caja cerrada: solo un admin puede corregirlo.
        const cajaCerrada =
          p.turno_caja_id != null && cajasCerradas.has(p.turno_caja_id);
        const puedeCorregir = getPermiso(user, 'caja_arqueos', 'editar');
        const cuentaNombre = p.cuenta_id
          ? cuentas.find((cuenta) => cuenta.id === p.cuenta_id)?.nombre
          : null;
        const medioLabel = cuentaNombre ?? MEDIO_PAGO_LABEL[p.medio_pago];
        return (
          <div
            key={p.id}
            className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-600"
          >
            <span>ya pagó {fmtMoney(p.monto)}</span>
            <span className="text-[10px] text-muted-foreground font-normal">
              ({medioLabel})
            </span>
            {p.reserva_jugador_id == null && (
              <span
                className="text-[10px] font-normal text-amber-600"
                title="Este cobro no tiene persona asignada; se muestra acá por ser el titular. Corregí el monto o eliminá el pago si corresponde."
              >
                sin asignar
              </span>
            )}
            {!readOnly && cajaCerrada && !puedeCorregir && (
              <span
                className="inline-flex items-center gap-1 text-[10px] font-normal text-muted-foreground"
                title="Este cobro ya fue cerrado en caja. Pedile a un administrador que lo corrija con motivo."
              >
                <Lock className="h-3 w-3" />
                caja cerrada
              </span>
            )}
            {!readOnly && (!cajaCerrada || puedeCorregir) && (
              isEditing ? (
                <div className="flex flex-col gap-1">
                  {cajaCerrada && (
                    <Input
                      value={motivo}
                      onChange={(e) => {
                        setMotivo(e.target.value);
                        setLocalError(null);
                      }}
                      placeholder="Motivo de la corrección"
                      className="h-7 text-[11px]"
                      disabled={disabled}
                    />
                  )}
                  <div className="flex items-center gap-1">
                    <Input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0.01"
                      value={montoEditStr}
                      onChange={(e) => {
                        setMontoEditStr(e.target.value);
                        setLocalError(null);
                      }}
                      placeholder="Nuevo monto"
                      className="h-7 w-24 text-[11px]"
                      disabled={disabled}
                    />
                    <button
                      type="button"
                      onClick={cancelar}
                      disabled={disabled}
                      className="rounded p-0.5 hover:bg-muted text-muted-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => confirmarCorreccionMonto(p, cajaCerrada)}
                      disabled={disabled}
                      className="rounded bg-primary p-0.5 text-primary-foreground hover:bg-primary/90"
                      title="Guardar monto corregido"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  </div>
                  {localError && (
                    <span className="text-[9px] text-destructive">{localError}</span>
                  )}
                </div>
              ) : isConfirming ? (
                <div className="flex flex-col gap-1">
                  {cajaCerrada && (
                    <Input
                      value={motivo}
                      onChange={(e) => {
                        setMotivo(e.target.value);
                        setLocalError(null);
                      }}
                      placeholder="Motivo de la corrección"
                      className="h-7 text-[11px]"
                      disabled={disabled}
                    />
                  )}
                  <div className="flex items-center gap-1">
                    <span className="text-[9px] text-destructive font-semibold">
                      {cajaCerrada ? '¿Corregir?' : '¿Borrar?'}
                    </span>
                    <button
                      type="button"
                      onClick={cancelar}
                      disabled={disabled}
                      className="rounded p-0.5 hover:bg-muted text-muted-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        if (cajaCerrada && motivo.trim() === '') {
                          setLocalError('Indicá el motivo de la corrección.');
                          return;
                        }
                        await onEliminarPago(
                          p.id,
                          cajaCerrada ? motivo.trim() : undefined,
                        );
                        cancelar();
                      }}
                      disabled={disabled}
                      className="rounded bg-destructive p-0.5 text-destructive-foreground hover:bg-destructive/90"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                  </div>
                  {localError && (
                    <span className="text-[9px] text-destructive">{localError}</span>
                  )}
                </div>
              ) : (
                <span className="inline-flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setLocalError(null);
                      setEditandoPagoId(p.id);
                      setConfirmingPagoId(null);
                      setMontoEditStr(String(p.monto));
                      setMotivo('');
                    }}
                    disabled={disabled}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                    title={
                      cajaCerrada
                        ? 'Corregir el monto de este cobro (caja cerrada: requiere motivo)'
                        : 'Corregir el monto de este cobro'
                    }
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLocalError(null);
                      setConfirmingPagoId(p.id);
                      setEditandoPagoId(null);
                    }}
                    disabled={disabled}
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive transition-colors"
                    title={
                      cajaCerrada
                        ? 'Corregir un cobro de caja cerrada (requiere motivo)'
                        : 'Eliminar este pago'
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </span>
              )
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Etiqueta "debe"/"pagó" + monto grande a la derecha. 17px para
 * jugadores (legible de un vistazo), 14px para invitados (más
 * compactos porque sólo pagan consumos).
 */
function MontoEstado({
  saldo,
  compacta,
}: {
  saldo: SaldoPersona | undefined;
  compacta?: boolean;
}) {
  if (!saldo || saldo.parteTotal === 0) return null;

  const esPagado = saldo.estado === 'saldada';
  const montoVisible = esPagado ? saldo.yaPagadoTotal : saldo.saldo;
  const color = esPagado ? COLOR_OK : COLOR_WARN;
  const label = esPagado ? 'pagó' : 'debe';

  return (
    <div className="flex shrink-0 flex-col items-end leading-tight">
      <span
        className="text-[10px] font-medium uppercase tracking-wide"
        style={{ color }}
      >
        {label}
      </span>
      <span
        className={cn(
          'font-semibold tabular-nums',
          compacta ? 'text-sm' : 'text-[17px]',
        )}
        style={{ color }}
      >
        {fmtMoney(montoVisible)}
      </span>
    </div>
  );
}

/**
 * Acción única por fila: botón "Cobrar" verde si debe; ícono tilde
 * verde si pagó. Si cobrosBloqueados (legacy o reserva cancelada),
 * tampoco se muestra el botón.
 */
function AccionCobrar({
  saldo,
  cobrosBloqueados,
  cobrandoActivo,
  disabled,
  onPedirCobrar,
  compacta,
}: {
  saldo: SaldoPersona | undefined;
  cobrosBloqueados: boolean;
  cobrandoActivo: boolean;
  disabled: boolean;
  onPedirCobrar: () => void;
  compacta?: boolean;
}) {
  if (!saldo || saldo.parteTotal === 0) return null;

  if (saldo.estado === 'saldada') {
    return (
      <div
        className={cn(
          'flex shrink-0 items-center justify-center',
          compacta ? 'h-7 w-7' : 'h-8 w-8',
        )}
        style={{ color: COLOR_OK }}
        aria-label="Pagado"
      >
        <CheckCircle2 className="h-5 w-5" />
      </div>
    );
  }

  if (cobrosBloqueados || cobrandoActivo) return null;

  return (
    <Button
      type="button"
      size="sm"
      onClick={onPedirCobrar}
      disabled={disabled}
      className={cn(
        'shrink-0 font-medium transition-opacity hover:opacity-90',
        compacta ? 'h-7 px-2 text-[11px]' : 'h-8 px-3 text-xs',
      )}
      style={{
        backgroundColor: COLOR_OK,
        color: 'hsl(var(--estado-pagada-foreground))',
      }}
    >
      Cobrar
    </Button>
  );
}

// ─────────────────────────────────────────────────────────────────────
// CobrarPersonaInline — mini-form de cobro
// ─────────────────────────────────────────────────────────────────────

function CobrarPersonaInline({
  nombre,
  saldo,
  globalRestante,
  nombreLibreActual,
  cuentaCorriente,
  onCancelar,
  onConfirmar,
  disabled,
}: {
  nombre: string;
  saldo: SaldoPersona;
  globalRestante: number;
  nombreLibreActual?: string | null;
  /** 0210: la ficha del jugador tiene cuenta corriente activa. */
  cuentaCorriente?: boolean;
  onCancelar: () => void;
  onConfirmar: (
    saldo: SaldoPersona,
    medio: MedioPago,
    obs: string | null,
    monto: number,
    nombreInvitado: string | null,
    darPorSaldado?: boolean,
    cuentaId?: number | null,
  ) => Promise<void>;
  disabled: boolean;
}) {
  const montoFieldId = useId();
  const nombreInvitadoFieldId = useId();
  // Monto editable en pesos y centavos, pre-relleno con el saldo completo.
  const [montoStr, setMontoStr] = useState<string>(String(saldo.saldo));
  // Nombre del invitado (0065): solo para tipo='invitado'. Pre-rellena con el
  // nombre_libre actual; vacío si es "Invitado N" (label calculado).
  const [nombreInvitado, setNombreInvitado] = useState<string>(
    nombreLibreActual ?? '',
  );

  const { club } = useSession();
  const cuentasQuery = useCuentas();
  const cuentasActivas = useMemo(() => {
    return (cuentasQuery.data ?? []).filter((c) => c.activa);
  }, [cuentasQuery.data]);

  const [selectedCuentaId, setSelectedCuentaId] = useState<number | null>(() => {
    if (cuentasActivas.length > 0) {
      const def = cuentasActivas.find((c) => c.tipo === 'efectivo' || c.es_caja_fisica) ?? cuentasActivas[0];
      return def ? def.id : null;
    }
    return null;
  });

  const [medio, setMedio] = useState<MedioPago | null>(() => {
    if (cuentasActivas.length > 0) {
      const def = cuentasActivas.find((c) => c.tipo === 'efectivo' || c.es_caja_fisica) ?? cuentasActivas[0];
      if (def) return mapCuentaToMedioPago(def.tipo);
    }
    return 'efectivo';
  });

  const cuentaElegida = useMemo(() => {
    return cuentasActivas.find((c) => c.id === selectedCuentaId) ?? null;
  }, [cuentasActivas, selectedCuentaId]);

  useEffect(() => {
    // 0210: no auto-seleccionar cuenta cuando el medio es 'cuenta_corriente'
    // (no mueve plata — el usuario lo eligió a propósito con cuenta null).
    if (medio === 'cuenta_corriente') return;
    if (selectedCuentaId === null && cuentasActivas.length > 0) {
      const def = cuentasActivas.find((c) => c.tipo === 'efectivo' || c.es_caja_fisica) ?? cuentasActivas[0];
      if (def) {
        setSelectedCuentaId(def.id);
        setMedio(mapCuentaToMedioPago(def.tipo));
      }
    }
  }, [cuentasActivas, selectedCuentaId, medio]);

  const [obs, setObs] = useState('');
  const [darPorSaldado, setDarPorSaldado] = useState(false);
  const [errorLocal, setErrorLocal] = useState<string | null>(null);

  const montoIngresado = Number(montoStr);
  const montoEnCentavos = Math.round(montoIngresado * 100);
  const montoValido =
    montoStr.trim() !== '' &&
    Number.isFinite(montoIngresado) &&
    montoEnCentavos >= 1 &&
    Math.abs(montoIngresado * 100 - montoEnCentavos) < 1e-7;
  const montoNum = montoValido ? montoEnCentavos / 100 : 0;
  const saldoCentavos = Math.round(saldo.saldo * 100);
  const saldoGlobalCentavos = Math.round(globalRestante * 100);
  const saldoRestante = montoValido && montoEnCentavos < saldoCentavos
    ? (saldoCentavos - montoEnCentavos) / 100
    : 0;
  const esParcial = montoValido && montoEnCentavos < saldoCentavos;
  const esCobroMayor = montoValido && montoEnCentavos > saldoCentavos;
  const superaSaldoTurno = montoValido && montoEnCentavos > saldoGlobalCentavos;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorLocal(null);
    if (!medio && selectedCuentaId === null) {
      setErrorLocal('Elegí una cuenta o medio de pago.');
      return;
    }
    if (!montoValido) {
      setErrorLocal('Ingresá un monto válido (mínimo $0,01 y hasta dos decimales).');
      return;
    }
    await onConfirmar(
      saldo,
      medio ?? 'otro',
      obs.trim() === '' ? null : obs.trim(),
      montoNum,
      nombreInvitado.trim() === '' ? null : nombreInvitado.trim(),
      esParcial && darPorSaldado,
      selectedCuentaId,
    );
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-2 rounded-md border border-primary/30 bg-background p-2"
      noValidate
    >
      <h5 className="text-xs font-semibold text-foreground">
        Cobrar a {nombre}
      </h5>

      {/* Nombre del invitado (0065) — solo para invitados. Al confirmar, si se
          ingresó, se guarda en reserva_jugadores.nombre_libre antes de cobrar. */}
      {saldo.tipo === 'invitado' && (
        <div className="space-y-1">
          <Label htmlFor={nombreInvitadoFieldId} className="text-xs">
            Nombre del invitado (opcional)
          </Label>
          <Input
            id={nombreInvitadoFieldId}
            type="text"
            value={nombreInvitado}
            onChange={(e) => setNombreInvitado(e.target.value)}
            disabled={disabled}
            maxLength={120}
            placeholder="Ej: Carlos García"
            className="h-7 text-xs"
          />
        </div>
      )}

      {/* Monto a cobrar — admite centavos para poder cerrar saldos por redondeo. */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <Label htmlFor={montoFieldId} className="text-xs">
            Monto a cobrar
          </Label>
          <span className="text-[11px] text-muted-foreground">
            Saldo:{' '}
            <span className="font-medium tabular-nums text-foreground">
              {fmtMoney(saldo.saldo)}
            </span>
          </span>
        </div>
        <Input
          id={montoFieldId}
          type="number"
          inputMode="decimal"
          min="0.01"
          step="0.01"
          value={montoStr}
          onChange={(e) => setMontoStr(e.target.value)}
          disabled={disabled}
          className="h-8 text-sm tabular-nums"
          aria-label={`Monto a cobrar a ${nombre}`}
        />
        {esParcial && (
          <div className="space-y-1.5 pt-1">
            <p className="text-[11px]" style={{ color: COLOR_WARN }}>
              Quedará un saldo pendiente de{' '}
              <span className="font-medium tabular-nums">
                {fmtMoney(saldoRestante)}
              </span>{' '}
              para esta persona.
            </p>
            <label className="flex items-center gap-1.5 cursor-pointer text-[11px] text-foreground font-medium">
              <input
                type="checkbox"
                checked={darPorSaldado}
                onChange={(e) => setDarPorSaldado(e.target.checked)}
                disabled={disabled}
                className="h-3.5 w-3.5 rounded border-border text-primary focus:ring-primary"
              />
              <span>Dar por saldado con este pago y redistribuir el resto ({fmtMoney(saldoRestante)}) a los demás</span>
            </label>
          </div>
        )}
        {(esCobroMayor || superaSaldoTurno) && (
          <p className="text-[11px] text-muted-foreground">
            {superaSaldoTurno
              ? `Se cubre el saldo pendiente del turno (${fmtMoney(globalRestante)}); el excedente de ${fmtMoney((montoEnCentavos - saldoGlobalCentavos) / 100)} se registrará como ingreso de Canchas.`
              : `El excedente cubrirá el saldo de otras personas. Saldo global restante tras el pago: ${fmtMoney(Math.max(0, saldoGlobalCentavos - montoEnCentavos) / 100)}.`}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <Label className="text-xs font-semibold">Cuenta / Medio de cobro</Label>
          {cuentaElegida && (
            <span className="text-[10px] text-muted-foreground">
              Destino:{' '}
              <strong className="text-foreground">
                {medio === 'cuenta_corriente'
                  ? `Cta. Cte. · ${nombre}`
                  : cuentaElegida.nombre}
              </strong>
            </span>
          )}
          {!cuentaElegida && medio === 'cuenta_corriente' && (
            <span className="text-[10px] text-muted-foreground">
              Destino:{' '}
              <strong className="text-foreground">
                Cta. Cte. · {nombre}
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
                    setMedio(mapCuentaToMedioPago(c.tipo));
                  }}
                  disabled={disabled}
                  aria-pressed={isSelected}
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-[11px] font-medium transition-all flex items-center gap-1.5',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                    isSelected
                      ? 'border-primary bg-primary text-primary-foreground shadow-sm font-semibold'
                      : 'border-border bg-card text-foreground font-semibold shadow-2xs hover:bg-muted/80',
                  )}
                >
                  <span className="font-bold">{c.nombre}</span>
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

            {!cuentasActivas.some((c) => c.nombre.toLowerCase().includes('tarjeta')) && (
              <button
                type="button"
                onClick={() => {
                  setSelectedCuentaId(null);
                  setMedio('tarjeta');
                }}
                disabled={disabled}
                aria-pressed={selectedCuentaId === null && medio === 'tarjeta'}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors',
                  selectedCuentaId === null && medio === 'tarjeta'
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm font-semibold'
                    : 'border-border bg-background text-foreground hover:bg-muted',
                )}
              >
                Tarjeta
              </button>
            )}

            {/* 0210: pasar la deuda a la cuenta corriente del jugador.
                No mueve plata: el turno queda saldado y la deuda vive en
                su CC hasta que se cobre. */}
            {cuentaCorriente && (
              <button
                type="button"
                onClick={() => {
                  setSelectedCuentaId(null);
                  setMedio('cuenta_corriente');
                }}
                disabled={disabled}
                aria-pressed={selectedCuentaId === null && medio === 'cuenta_corriente'}
                title="Pasa la deuda a la cuenta corriente del jugador (se cobra después)"
                className={cn(
                  'rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors',
                  selectedCuentaId === null && medio === 'cuenta_corriente'
                    ? 'border-amber-500 bg-amber-500 text-white shadow-sm font-semibold'
                    : 'border-amber-500/50 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-400',
                )}
              >
                Cta. Cte.
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap gap-1">
            {MEDIOS_PAGO_LIST.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setSelectedCuentaId(null);
                  setMedio(m);
                }}
                disabled={disabled}
                aria-pressed={medio === m}
                className={cn(
                  'rounded-md border px-2 py-1 text-[11px] font-medium transition-colors',
                  medio === m
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-background text-foreground hover:bg-muted',
                )}
              >
                {MEDIO_PAGO_LABEL[m]}
              </button>
            ))}
            {cuentaCorriente && (
              <button
                type="button"
                onClick={() => {
                  setSelectedCuentaId(null);
                  setMedio('cuenta_corriente');
                }}
                disabled={disabled}
                aria-pressed={medio === 'cuenta_corriente'}
                title="Pasa la deuda a la cuenta corriente del jugador (se cobra después)"
                className={cn(
                  'rounded-md border px-2 py-1 text-[11px] font-medium transition-colors',
                  medio === 'cuenta_corriente'
                    ? 'border-amber-500 bg-amber-500 text-white'
                    : 'border-amber-500/50 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-400',
                )}
              >
                Cta. Cte.
              </button>
            )}
          </div>
        )}
      </div>

      {(medio === 'transferencia' || cuentaElegida?.tipo === 'banco') && (
        (() => {
          const clubExt = club as unknown as {
            cbu_alias?: string;
            nombre_banco?: string;
            config?: { deposito?: { transferencia_alias?: string } };
          } | null;
          const alias = clubExt?.cbu_alias || clubExt?.config?.deposito?.transferencia_alias;
          const banco = clubExt?.nombre_banco;
          if (!alias && !banco) return null;
          return (
            <div className="rounded border border-primary/20 bg-primary/5 p-2 text-xs space-y-0.5">
              <span className="font-semibold text-[10px] text-primary uppercase tracking-wider block">
                Cuenta de destino del club:
              </span>
              {banco && (
                <div className="text-[11px] text-muted-foreground">
                  Banco: <strong className="text-foreground">{banco}</strong>
                </div>
              )}
              {alias && (
                <div className="text-[11px] text-muted-foreground">
                  CBU/Alias: <strong className="text-foreground select-all">{alias}</strong>
                </div>
              )}
            </div>
          );
        })()
      )}

      <div className="space-y-1">
        <Label className="text-xs">
          {medio === 'transferencia' || cuentaElegida?.tipo === 'banco' || cuentaElegida?.tipo === 'billetera'
            ? '¿Quién transfirió o comprobante? (opcional)'
            : 'Observación (opcional)'}
        </Label>
        <Input
          type="text"
          value={obs}
          onChange={(e) => setObs(e.target.value)}
          disabled={disabled}
          maxLength={medio === 'transferencia' ? 120 : 500}
          placeholder={
            medio === 'transferencia' || cuentaElegida?.tipo === 'banco' || cuentaElegida?.tipo === 'billetera'
              ? 'Nombre del titular, alias o nro. comprobante'
              : 'Notas internas…'
          }
          className="h-7 text-xs"
        />
      </div>

      {errorLocal && (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 p-1.5 text-[11px] text-destructive"
        >
          {errorLocal}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancelar}
          disabled={disabled}
        >
          Cancelar
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={disabled}
          className="font-medium transition-opacity hover:opacity-90"
          style={{
            backgroundColor: COLOR_OK,
            color: 'hsl(var(--estado-pagada-foreground))',
          }}
        >
          Confirmar cobro
        </Button>
      </div>
    </form>
  );
}
