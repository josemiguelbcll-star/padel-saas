import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Ban,
  Building2,
  FileSpreadsheet,
  Loader2,
  Search,
  User,
  Wallet,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { DataPagination } from '@/components/data-table/DataPagination';
import { useClientPagination } from '@/components/data-table/useClientPagination';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { getPermiso } from '@/lib/permisos';
import { useSession } from '@/features/auth';
import { useCuentas, CUENTAS_QUERY_KEY } from '@/features/configuracion/hooks/useCuentas';
import { useUsuariosClub } from '@/features/configuracion/hooks/useUsuariosClub';
import {
  useMovimientosCuentas,
  MOVIMIENTOS_CUENTAS_QUERY_KEY,
  type OrigenMovimientoCuenta,
  type MovimientoCuentaItem,
} from './hooks/useMovimientosCuentas';
import { useTurnosCajaHistorial } from './hooks/useTurnosCajaHistorial';

const AR_TZ = 'America/Argentina/Buenos_Aires';
type FiltroTipoMovimiento = 'todos' | 'ingresos' | 'egresos' | 'transferencias';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(n);
}

const fechaHoraFmt = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: AR_TZ,
});

function fmtFechaHora(iso: string): string {
  try {
    return fechaHoraFmt.format(new Date(iso));
  } catch {
    return iso;
  }
}

const turnoFmt = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: AR_TZ,
});

function fmtTurno(iso: string): string {
  try {
    return turnoFmt.format(new Date(iso));
  } catch {
    return iso;
  }
}

function hoyAR(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AR_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function inicioSemanaAR(): string {
  const now = new Date();
  const day = now.getDay(); // 0 es domingo
  const diff = now.getDate() - day + (day === 0 ? -6 : 1); // lunes
  const lunes = new Date(now.setDate(diff));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AR_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(lunes);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function inicioMesAR(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: AR_TZ,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${y}-${m}-01`;
}

const ORIGEN_LABELS: Record<OrigenMovimientoCuenta, { label: string; badgeClass: string }> = {
  reserva_pago: { label: 'Turno', badgeClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20' },
  venta: { label: 'Buffet', badgeClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' },
  mesa_cobro: { label: 'Abono Mesa', badgeClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' },
  venta_correccion: { label: 'Corrección de venta', badgeClass: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20' },
  venta_reversion: { label: 'Anulación buffet', badgeClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' },
  clase_cobro: { label: 'Clase', badgeClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20' },
  gasto: { label: 'Gasto', badgeClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' },
  otro_ingreso: { label: 'Otro Ingreso', badgeClass: 'bg-teal-500/10 text-teal-600 dark:text-teal-400 border-teal-500/20' },
  gasto_cuota: { label: 'Cuota CxP', badgeClass: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20' },
  caja_manual: { label: 'Caja Manual', badgeClass: 'bg-orange-500/10 text-orange-600 dark:text-orange-400 border-orange-500/20' },
  transferencia_origen: { label: 'Transferencia Salida', badgeClass: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20' },
  transferencia_destino: { label: 'Transferencia Entrada', badgeClass: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20' },
  retiro: { label: 'Retiro', badgeClass: 'bg-fuchsia-500/10 text-fuchsia-600 dark:text-fuchsia-400 border-fuchsia-500/20' },
  cuenta_corriente: { label: 'Cta. Cte.', badgeClass: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20' },
};

export function MovimientosCuentasPage() {
  // useSession hook
  const { club, user } = useSession();
  const queryClient = useQueryClient();
  const cuentasQuery = useCuentas();
  const cuentas = useMemo(() => cuentasQuery.data ?? [], [cuentasQuery.data]);
  const usuariosQuery = useUsuariosClub();
  const usuarios = useMemo(() => {
    return (usuariosQuery.data ?? []).filter((u) => !club?.id || u.club_id === club.id);
  }, [usuariosQuery.data, club?.id]);

  // Filtros
  const [desde, setDesde] = useState<string>(inicioMesAR);
  const [hasta, setHasta] = useState<string>(hoyAR);
  const [cuentaId, setCuentaId] = useState<number | null>(null);
  const [turnoCajaId, setTurnoCajaId] = useState<number | null>(null);
  const [usuarioId, setUsuarioId] = useState<string | 'todos'>('todos');
  const [filtroTipo, setFiltroTipo] = useState<FiltroTipoMovimiento>('todos');
  const [search, setSearch] = useState('');
  const [movimientoDetalle, setMovimientoDetalle] = useState<MovimientoCuentaItem | null>(null);

  // Corrección de cuenta (reasignar cobro de turno/clase/mesa/venta a otra cuenta)
  const [corregirOpen, setCorregirOpen] = useState(false);
  const [corregirCuentaId, setCorregirCuentaId] = useState<number | ''>('');
  const [corregirMotivo, setCorregirMotivo] = useState('');
  const [corregirError, setCorregirError] = useState<string | null>(null);
  const [corregirPending, setCorregirPending] = useState(false);

  // Anulación de cobro (fn_anular_cobro, 0204)
  const [anularOpen, setAnularOpen] = useState(false);
  const [anularMotivo, setAnularMotivo] = useState('');
  const [anularError, setAnularError] = useState<string | null>(null);
  const [anularPending, setAnularPending] = useState(false);

  const turnosQuery = useTurnosCajaHistorial();
  const turnosFiltrados = useMemo(() => {
    return (turnosQuery.data ?? []).filter(
      (t) => t.fecha_jornada >= desde && t.fecha_jornada <= hasta
    );
  }, [turnosQuery.data, desde, hasta]);

  const movimientosQuery = useMovimientosCuentas({
    desde,
    hasta,
    cuentaId,
    turnoCajaId,
  });

  const rawRows = useMemo(() => movimientosQuery.data ?? [], [movimientosQuery.data]);

  // Filtrado client-side por tipo de flujo, usuario y búsqueda
  const filteredRows = useMemo(() => {
    let rows = rawRows;

    if (usuarioId !== 'todos') {
      rows = rows.filter((r) => r.usuario_id === usuarioId);
    }

    if (filtroTipo === 'ingresos') {
      rows = rows.filter((r) => r.signo > 0 && !r.origen.startsWith('transferencia'));
    } else if (filtroTipo === 'egresos') {
      rows = rows.filter((r) => r.signo < 0 && !r.origen.startsWith('transferencia'));
    } else if (filtroTipo === 'transferencias') {
      rows = rows.filter((r) => r.origen.startsWith('transferencia'));
    }

    const q = search.trim().toLowerCase();
    if (q !== '') {
      rows = rows.filter(
        (r) =>
          r.concepto.toLowerCase().includes(q) ||
          (r.detalle?.toLowerCase().includes(q) ?? false) ||
          r.cuenta_nombre.toLowerCase().includes(q) ||
          r.usuario_nombre.toLowerCase().includes(q)
      );
    }

    return rows;
  }, [rawRows, usuarioId, filtroTipo, search]);

  // Métricas del período
  const paginacion = useClientPagination(filteredRows, 25);

  const { totalIngresos, totalEgresos, flujoNeto } = useMemo(() => {
    let ingresos = 0;
    let egresos = 0;
    for (const r of filteredRows) {
      if (r.signo > 0) {
        ingresos += r.monto;
      } else {
        egresos += r.monto;
      }
    }
    return {
      totalIngresos: ingresos,
      totalEgresos: egresos,
      flujoNeto: ingresos - egresos,
    };
  }, [filteredRows]);

  // Saldo de la cuenta seleccionada o saldo total
  const saldoCuentaActual = useMemo(() => {
    if (cuentaId) {
      const c = cuentas.find((x) => x.id === cuentaId);
      return c?.saldo ?? 0;
    }
    return cuentas.reduce((acc, c) => acc + (c.saldo ?? 0), 0);
  }, [cuentas, cuentaId]);

  // Acciones de fecha rápida
  function setRangoHoy() {
    const h = hoyAR();
    setDesde(h);
    setHasta(h);
  }

  function setRangoSemana() {
    setDesde(inicioSemanaAR());
    setHasta(hoyAR());
  }

  function setRangoMes() {
    setDesde(inicioMesAR());
    setHasta(hoyAR());
  }

  // Exportar a Excel
  async function handleExportExcel() {
    if (filteredRows.length === 0) return;
    const XLSX = await import('xlsx');
    const headers = [
      'Fecha y Hora',
      'Cuenta',
      'Tipo de Cuenta',
      'Origen',
      'Concepto',
      'Detalle / Referencia',
      'Usuario que lo realizó',
      'Signo',
      'Monto',
    ];

    const data = filteredRows.map((r) => [
      fmtFechaHora(r.fecha_hora),
      r.cuenta_nombre,
      r.tipo_cuenta,
      ORIGEN_LABELS[r.origen]?.label ?? r.origen,
      r.concepto,
      r.detalle ?? '',
      r.usuario_nombre,
      r.signo === 0 ? '' : r.signo > 0 ? '+' : '-',
      r.monto,
    ]);

    // Fila totalizadora
    data.push([
      '',
      '',
      '',
      '',
      'TOTAL NETO',
      '',
      '',
      flujoNeto >= 0 ? '+' : '-',
      flujoNeto,
    ]);

    const ws = XLSX.utils.aoa_to_sheet([headers, ...data]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Movimientos');
    XLSX.writeFile(wb, `movimientos_cuentas_${desde}_${hasta}.xlsx`);
  }

  // ── Corrección de cuenta ──────────────────────────────────────────────
  // Orígenes corregibles: turno, clase, abono de mesa y pago de venta.
  // Ojo: la vista llama 'venta' a los venta_pagos; el RPC espera 'venta_pago'.
  const esCorregible =
    movimientoDetalle !== null &&
    (movimientoDetalle.origen === 'reserva_pago' ||
      movimientoDetalle.origen === 'clase_cobro' ||
      movimientoDetalle.origen === 'mesa_cobro' ||
      movimientoDetalle.origen === 'venta');
  const corregibleRefId =
    movimientoDetalle !== null && esCorregible
      ? Number(movimientoDetalle.id.split('_').pop())
      : null;
  const puedeCorregirCuenta = getPermiso(user, 'caja', 'editar');

  // Anulable: mismos orígenes de cobro, solo ingresos (no reembolsos ni
  // reversas, que ya son movimientos negativos).
  const esAnulable =
    movimientoDetalle !== null &&
    movimientoDetalle.signo > 0 &&
    (movimientoDetalle.origen === 'reserva_pago' ||
      movimientoDetalle.origen === 'clase_cobro' ||
      movimientoDetalle.origen === 'mesa_cobro' ||
      movimientoDetalle.origen === 'venta' ||
      movimientoDetalle.origen === 'cuenta_corriente');
  const anulableRefId =
    movimientoDetalle !== null && esAnulable
      ? Number(movimientoDetalle.id.split('_').pop())
      : null;
  const puedeAnular = puedeCorregirCuenta && esAnulable && anulableRefId !== null && !Number.isNaN(anulableRefId);

  function abrirAnulacion() {
    if (!puedeAnular) return;
    setAnularMotivo('');
    setAnularError(null);
    setAnularOpen(true);
  }

  async function handleAnularCobro() {
    if (!movimientoDetalle || anulableRefId === null || Number.isNaN(anulableRefId)) {
      return;
    }
    setAnularPending(true);
    setAnularError(null);
    try {
      const motivo = anularMotivo.trim() === '' ? null : anularMotivo.trim();
      const { error } =
        movimientoDetalle.origen === 'cuenta_corriente'
          ? await supabase.rpc('fn_anular_movimiento_cc', {
              p_movimiento_id: anulableRefId,
              p_motivo: motivo,
            })
          : await supabase.rpc('fn_anular_cobro', {
              p_origen:
                movimientoDetalle.origen === 'venta' ? 'venta_pago' : movimientoDetalle.origen,
              p_id: anulableRefId,
              p_motivo: motivo,
            });
      if (error) throw new Error(mapPostgrestError(error));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MOVIMIENTOS_CUENTAS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: CUENTAS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ['caja-movimientos'] }),
        queryClient.invalidateQueries({ queryKey: ['caja-abierta-resumen'] }),
      ]);
      setAnularOpen(false);
      setMovimientoDetalle(null);
    } catch (err) {
      setAnularError(
        err instanceof Error ? err.message : 'No se pudo anular el cobro.'
      );
    } finally {
      setAnularPending(false);
    }
  }
  const cuentasParaCorregir = useMemo(
    () =>
      cuentas.filter(
        (c) => c.activa && c.id !== movimientoDetalle?.cuenta_id
      ),
    [cuentas, movimientoDetalle?.cuenta_id]
  );

  function abrirCorreccion() {
    if (!esCorregible) return;
    setCorregirCuentaId('');
    setCorregirMotivo('');
    setCorregirError(null);
    setCorregirOpen(true);
  }

  async function handleCorregirCuenta() {
    if (
      !movimientoDetalle ||
      corregibleRefId === null ||
      Number.isNaN(corregibleRefId) ||
      corregirCuentaId === ''
    ) {
      return;
    }
    setCorregirPending(true);
    setCorregirError(null);
    try {
      const { error } = await supabase.rpc('fn_reasignar_cuenta_cobro', {
        p_origen:
          movimientoDetalle.origen === 'venta' ? 'venta_pago' : movimientoDetalle.origen,
        p_id: corregibleRefId,
        p_cuenta_id: Number(corregirCuentaId),
        p_motivo: corregirMotivo.trim() === '' ? null : corregirMotivo.trim(),
      });
      if (error) throw new Error(mapPostgrestError(error));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MOVIMIENTOS_CUENTAS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: CUENTAS_QUERY_KEY }),
      ]);
      setCorregirOpen(false);
      setMovimientoDetalle(null);
    } catch (err) {
      setCorregirError(
        err instanceof Error ? err.message : 'No se pudo corregir la cuenta.'
      );
    } finally {
      setCorregirPending(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Building2 className="h-5 w-5 text-primary" />
            Movimientos de Cuentas y Tesorería
          </h2>
          <p className="text-sm text-muted-foreground">
            Auditoría integral de movimientos bancarios, transferencias y cobros por cuenta con registro de usuario.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportExcel}
            disabled={filteredRows.length === 0}
            className="gap-1.5"
          >
            <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
            <span>Exportar Excel</span>
          </Button>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              {cuentaId ? 'Saldo Cuenta Actual' : 'Saldo Total Tesorería'}
            </span>
            <Wallet className="h-4 w-4 text-primary" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold tracking-tight text-foreground">
              {fmtMoney(saldoCuentaActual)}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {cuentaId
              ? cuentas.find((c) => c.id === cuentaId)?.nombre
              : 'Consolidado de todas las cuentas activas'}
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              Ingresos del Período
            </span>
            <ArrowDownLeft className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold tracking-tight text-emerald-600 dark:text-emerald-400">
              +{fmtMoney(totalIngresos)}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Cobros, ventas y entradas registradas
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              Egresos del Período
            </span>
            <ArrowUpRight className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold tracking-tight text-rose-600 dark:text-rose-400">
              -{fmtMoney(totalEgresos)}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Gastos y cuotas pagadas
          </p>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              Flujo Neto Período
            </span>
            <ArrowLeftRight className="h-4 w-4 text-primary" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span
              className={cn(
                'text-2xl font-bold tracking-tight',
                flujoNeto >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400'
              )}
            >
              {flujoNeto >= 0 ? '+' : ''}
              {fmtMoney(flujoNeto)}
            </span>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Diferencia entre ingresos y egresos
          </p>
        </div>
      </div>

      {/* Barra de Filtros y Controles */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-sm">
        {/* Fila 1: Cuenta y Período rápido */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Selector de Cuentas */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground mr-1">Cuenta:</span>
            <button
              type="button"
              onClick={() => setCuentaId(null)}
              className={cn(
                'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                cuentaId === null
                  ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              )}
            >
              Todas las cuentas
            </button>
            {cuentas.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCuentaId(c.id)}
                className={cn(
                  'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors flex items-center gap-1.5',
                  cuentaId === c.id
                    ? 'border-primary bg-primary text-primary-foreground shadow-sm'
                    : 'border-border bg-background text-foreground hover:bg-muted'
                )}
              >
                <span>{c.nombre}</span>
                <span
                  className={cn(
                    'text-[10px] px-1 py-0.2 rounded uppercase tracking-wider',
                    cuentaId === c.id
                      ? 'bg-primary-foreground/20 text-primary-foreground'
                      : 'bg-muted text-muted-foreground'
                  )}
                >
                  {c.tipo === 'billetera' ? 'MP' : c.tipo === 'banco' ? 'Banco' : c.tipo}
                </span>
              </button>
            ))}
          </div>

          {/* Botones de período rápido */}
          <div className="flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-1">
            <button
              type="button"
              onClick={setRangoHoy}
              className={cn(
                'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                desde === hoyAR() && hasta === hoyAR()
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              Hoy
            </button>
            <button
              type="button"
              onClick={setRangoSemana}
              className={cn(
                'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                desde === inicioSemanaAR() && hasta === hoyAR()
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              Esta Semana
            </button>
            <button
              type="button"
              onClick={setRangoMes}
              className={cn(
                'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                desde === inicioMesAR() && hasta === hoyAR()
                  ? 'bg-background text-foreground shadow-xs font-semibold'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              Este Mes
            </button>
          </div>
        </div>

        {/* Fila 2: Rango personalizado, turno, usuario, tipo y buscador */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 items-end pt-2 border-t border-border/60">
          <div className="space-y-1">
            <Label className="text-xs">Desde</Label>
            <Input
              type="date"
              value={desde}
              onChange={(e) => setDesde(e.target.value)}
              className="h-8 text-xs"
            />
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Hasta</Label>
            <Input
              type="date"
              value={hasta}
              onChange={(e) => setHasta(e.target.value)}
              className="h-8 text-xs"
            />
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Turno de caja</Label>
            <select
              value={turnoCajaId ?? 'todos'}
              onChange={(e) =>
                setTurnoCajaId(e.target.value === 'todos' ? null : Number(e.target.value))
              }
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="todos">Todos los turnos</option>
              {turnosFiltrados.map((t) => (
                <option key={t.id} value={t.id}>
                  {fmtTurno(t.abierta_en)} ·{' '}
                  {t.cerrada_en ? `Cerrada ${fmtTurno(t.cerrada_en)}` : 'Abierta'}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Filtrar por Usuario</Label>
            <select
              value={usuarioId}
              onChange={(e) => setUsuarioId(e.target.value)}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="todos">Todos los usuarios</option>
              {usuarios.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.nombre} ({u.rol})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Tipo de Movimiento</Label>
            <select
              value={filtroTipo}
              onChange={(e) => setFiltroTipo(e.target.value as FiltroTipoMovimiento)}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="todos">Todos los movimientos</option>
              <option value="ingresos">Solo Ingresos (+)</option>
              <option value="egresos">Solo Egresos (-)</option>
              <option value="transferencias">Solo Transferencias internas</option>
            </select>
          </div>

          <div className="space-y-1">
            <Label className="text-xs">Búsqueda rápida</Label>
            <div className="relative">
              <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                type="text"
                placeholder="Concepto, usuario, detalle..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-8 pl-8 text-xs"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Tabla de Movimientos */}
      <div className="rounded-xl border border-border bg-card shadow-sm overflow-hidden">
        {movimientosQuery.isLoading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span className="text-sm">Cargando movimientos de cuentas...</span>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
            <Building2 className="h-8 w-8 text-muted-foreground/40" />
            <p className="text-sm font-medium">No se encontraron movimientos</p>
            <p className="text-xs">
              Probá cambiando el rango de fechas o seleccionando otra cuenta.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 font-semibold text-muted-foreground">
                <tr>
                  <th className="py-2.5 px-4">Fecha y Hora</th>
                  <th className="py-2.5 px-4">Cuenta</th>
                  <th className="py-2.5 px-4">Origen / Concepto</th>
                  <th className="py-2.5 px-4">Detalle / Referencia</th>
                  <th className="py-2.5 px-4">Usuario</th>
                  <th className="py-2.5 px-4 text-right">Monto</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {paginacion.pageItems.map((r) => {
                  const meta = ORIGEN_LABELS[r.origen] ?? {
                    label: r.origen,
                    badgeClass: 'bg-muted text-muted-foreground',
                  };
                  const esIngreso = r.signo > 0;
                  return (
                    <tr
                      key={r.id}
                      onClick={() => setMovimientoDetalle(r)}
                      className="hover:bg-muted/50 transition-colors cursor-pointer group"
                      title="Clic para ver detalle completo"
                    >
                      <td className="py-2.5 px-4 whitespace-nowrap text-muted-foreground font-mono">
                        {fmtFechaHora(r.fecha_hora)}
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 font-medium text-foreground">
                          <span>{r.cuenta_nombre}</span>
                          <span className="text-[10px] px-1 py-0.2 rounded bg-muted text-muted-foreground uppercase">
                            {r.tipo_cuenta === 'billetera' ? 'MP' : r.tipo_cuenta}
                          </span>
                        </div>
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-block px-1.5 py-0.5 text-[10px] font-medium rounded border',
                              meta.badgeClass
                            )}
                          >
                            {meta.label}
                          </span>
                          <span className="font-medium text-foreground">{r.concepto}</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-4 max-w-xs truncate text-muted-foreground" title={r.detalle ?? ''}>
                        {r.detalle ?? '—'}
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <div className="flex items-center gap-1 text-foreground">
                          <User className="h-3 w-3 text-muted-foreground" />
                          <span>{r.usuario_nombre}</span>
                          {r.usuario_rol && (
                            <span className="text-[9px] text-muted-foreground">({r.usuario_rol})</span>
                          )}
                        </div>
                      </td>
                      <td
                        className={cn(
                          'py-2.5 px-4 text-right font-mono font-medium whitespace-nowrap tabular-nums text-sm',
                          r.signo === 0
                            ? 'text-muted-foreground'
                            : esIngreso
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-rose-600 dark:text-rose-400'
                        )}
                      >
                        {r.signo === 0 ? '—' : `${esIngreso ? '+' : '-'}${fmtMoney(r.monto)}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="border-t-2 border-border bg-muted/20 font-medium">
                <tr>
                  <td colSpan={5} className="py-3 px-4 text-right text-xs font-semibold text-foreground uppercase tracking-wider">
                    Total del período ({filteredRows.length} movimientos):
                  </td>
                  <td
                    className={cn(
                      'py-3 px-4 text-right font-mono font-bold tabular-nums text-sm',
                      flujoNeto >= 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-rose-600 dark:text-rose-400'
                    )}
                  >
                    {flujoNeto >= 0 ? '+' : ''}
                    {fmtMoney(flujoNeto)}
                  </td>
                </tr>
              </tfoot>
            </table>
            <DataPagination pagination={paginacion} className="px-4" />
          </div>
        )}
      </div>

      {/* Modal para Info Detallada en Movimientos */}
      <Dialog
        open={Boolean(movimientoDetalle)}
        onOpenChange={(open) => {
          if (!open) setMovimientoDetalle(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base font-semibold">
              Detalle del Movimiento
            </DialogTitle>
          </DialogHeader>

          {movimientoDetalle && (
            <div className="space-y-4 py-2 text-sm">
              <div className="flex items-center justify-between rounded-lg border border-border bg-muted/30 p-3">
                <div>
                  <span className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">
                    Monto
                  </span>
                  <div
                    className={cn(
                      'text-xl font-bold font-mono',
                      movimientoDetalle.signo === 0
                        ? 'text-muted-foreground'
                        : movimientoDetalle.signo > 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-600 dark:text-rose-400'
                    )}
                  >
                    {movimientoDetalle.signo === 0
                      ? '—'
                      : `${movimientoDetalle.signo > 0 ? '+' : '-'}${fmtMoney(movimientoDetalle.monto)}`}
                  </div>
                </div>
                <div className="text-right">
                  <span className="text-xs text-muted-foreground uppercase tracking-wider font-semibold">
                    Tipo
                  </span>
                  <div>
                    <span
                      className={cn(
                        'inline-block px-2 py-0.5 text-xs font-medium rounded border mt-0.5',
                        ORIGEN_LABELS[movimientoDetalle.origen]?.badgeClass ?? 'bg-muted text-muted-foreground'
                      )}
                    >
                      {ORIGEN_LABELS[movimientoDetalle.origen]?.label ?? movimientoDetalle.origen}
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="space-y-1">
                  <span className="text-muted-foreground">Cuenta destino / origen</span>
                  <p className="font-medium text-foreground">
                    {movimientoDetalle.cuenta_nombre}{' '}
                    <span className="text-[10px] text-muted-foreground uppercase">
                      ({movimientoDetalle.tipo_cuenta})
                    </span>
                  </p>
                </div>

                <div className="space-y-1">
                  <span className="text-muted-foreground">Fecha y hora</span>
                  <p className="font-medium font-mono text-foreground">
                    {fmtFechaHora(movimientoDetalle.fecha_hora)}
                  </p>
                </div>

                <div className="space-y-1">
                  <span className="text-muted-foreground">Concepto</span>
                  <p className="font-medium text-foreground">
                    {movimientoDetalle.concepto}
                  </p>
                </div>

                <div className="space-y-1">
                  <span className="text-muted-foreground">Registrado por</span>
                  <p className="font-medium text-foreground">
                    {movimientoDetalle.usuario_nombre}{' '}
                    {movimientoDetalle.usuario_rol && (
                      <span className="text-muted-foreground">
                        ({movimientoDetalle.usuario_rol})
                      </span>
                    )}
                  </p>
                </div>
              </div>

              {movimientoDetalle.detalle && (
                <div className="space-y-1 rounded-md border border-border/80 bg-muted/20 p-2.5 text-xs">
                  <span className="font-medium text-muted-foreground">
                    Detalle / Observaciones / Comprobante:
                  </span>
                  <p className="text-foreground whitespace-pre-wrap break-words">
                    {movimientoDetalle.detalle}
                  </p>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="sm:justify-between gap-2">
            <div className="flex items-center gap-2">
              {puedeCorregirCuenta && esCorregible && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={abrirCorreccion}
                  className="gap-1.5 border-amber-500/50 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
                >
                  <ArrowLeftRight className="h-4 w-4" />
                  Corregir cuenta
                </Button>
              )}
              {puedeAnular && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={abrirAnulacion}
                  className="gap-1.5 border-rose-500/50 text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                >
                  <Ban className="h-4 w-4" />
                  Anular cobro
                </Button>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setMovimientoDetalle(null)}
            >
              Cerrar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: corregir cuenta del cobro */}
      <Dialog open={corregirOpen} onOpenChange={setCorregirOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Corregir cuenta del cobro</DialogTitle>
          </DialogHeader>

          {movimientoDetalle && (
            <div className="space-y-4">
              <div className="rounded-md border border-border bg-muted/30 p-3 text-sm space-y-1">
                <p className="font-medium text-foreground">
                  {movimientoDetalle.concepto}
                </p>
                <p className="text-muted-foreground">
                  {fmtMoney(movimientoDetalle.monto)} ·{' '}
                  {ORIGEN_LABELS[movimientoDetalle.origen]?.label ??
                    movimientoDetalle.origen}
                </p>
                <p className="text-xs text-muted-foreground">
                  Cuenta actual: <span className="font-medium text-foreground">{movimientoDetalle.cuenta_nombre}</span>
                </p>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="corregir-cuenta">Nueva cuenta</Label>
                <select
                  id="corregir-cuenta"
                  value={corregirCuentaId}
                  onChange={(e) =>
                    setCorregirCuentaId(
                      e.target.value === '' ? '' : Number(e.target.value)
                    )
                  }
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="">Seleccioná una cuenta…</option>
                  {cuentasParaCorregir.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.nombre}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="corregir-motivo">Motivo (opcional)</Label>
                <Input
                  id="corregir-motivo"
                  value={corregirMotivo}
                  onChange={(e) => setCorregirMotivo(e.target.value)}
                  placeholder="Ej: se cargó como efectivo pero fue transferencia"
                  maxLength={200}
                />
                <p className="text-[11px] text-muted-foreground">
                  Si el cobro ya fue cerrado en caja, el motivo es obligatorio
                  y solo puede hacerlo un administrador. El movimiento queda
                  auditado.
                </p>
              </div>

              {corregirError && (
                <p className="text-sm text-destructive">{corregirError}</p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setCorregirOpen(false)}
              disabled={corregirPending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={handleCorregirCuenta}
              disabled={corregirPending || corregirCuentaId === ''}
              className="gap-1.5"
            >
              {corregirPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Confirmar corrección
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: anular cobro */}
      <Dialog open={anularOpen} onOpenChange={setAnularOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Anular cobro</DialogTitle>
          </DialogHeader>

          {movimientoDetalle && (
            <div className="space-y-4">
              <div className="rounded-md border border-rose-500/30 bg-rose-500/5 p-3 text-sm space-y-1">
                <p className="font-medium text-foreground">
                  {movimientoDetalle.concepto}
                </p>
                <p className="text-muted-foreground">
                  {fmtMoney(movimientoDetalle.monto)} ·{' '}
                  {ORIGEN_LABELS[movimientoDetalle.origen]?.label ??
                    movimientoDetalle.origen}
                </p>
                <p className="text-xs text-muted-foreground">
                  Cuenta: <span className="font-medium text-foreground">{movimientoDetalle.cuenta_nombre}</span>
                  {' · '}Registrado por {movimientoDetalle.usuario_nombre}
                </p>
              </div>

              <p className="text-xs text-muted-foreground">
                El cobro se elimina del libro de cuentas y queda auditado.
                Si ya fue cerrado en caja, solo un administrador puede
                anularlo (con motivo) y se registra un ajuste compensatorio
                en la caja abierta.
              </p>

              <div className="space-y-1.5">
                <Label htmlFor="anular-motivo">Motivo</Label>
                <Input
                  id="anular-motivo"
                  value={anularMotivo}
                  onChange={(e) => setAnularMotivo(e.target.value)}
                  placeholder="Ej: cobro duplicado por error de carga"
                  maxLength={200}
                />
              </div>

              {anularError && (
                <p className="text-sm text-destructive">{anularError}</p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnularOpen(false)}
              disabled={anularPending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={handleAnularCobro}
              disabled={anularPending}
              className="gap-1.5"
            >
              {anularPending && <Loader2 className="h-4 w-4 animate-spin" />}
              Confirmar anulación
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
