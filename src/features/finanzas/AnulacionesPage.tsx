import { useMemo, useState } from 'react';
import {
  Ban,
  FileSpreadsheet,
  Loader2,
  Search,
  User,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { DataPagination } from '@/components/data-table/DataPagination';
import { useClientPagination } from '@/components/data-table/useClientPagination';
import {
  useAnulacionesList,
  type TipoAnulacion,
} from './hooks/useAnulacionesList';

const AR_TZ = 'America/Argentina/Buenos_Aires';

type FiltroTipo = 'todos' | TipoAnulacion;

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

const TIPO_LABELS: Record<TipoAnulacion, { label: string; badgeClass: string }> = {
  venta_anulada: { label: 'Venta anulada', badgeClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20' },
  venta_correccion: { label: 'Corrección de venta', badgeClass: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20' },
  cobro_turno: { label: 'Cobro de turno', badgeClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20' },
  cobro_clase: { label: 'Cobro de clase', badgeClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/20' },
  gasto: { label: 'Gasto', badgeClass: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/20' },
  pago_cuota: { label: 'Pago cuota CxP', badgeClass: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20' },
};

const MEDIO_LABELS: Record<string, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  mp: 'Mercado Pago',
  mercadopago: 'Mercado Pago',
  mercado_pago: 'Mercado Pago',
  tarjeta: 'Tarjeta',
  cuenta_corriente: 'Cta. corriente',
  deposito: 'Depósito',
  otro: 'Otro',
};

export function AnulacionesPage() {
  const [desde, setDesde] = useState<string>(inicioMesAR);
  const [hasta, setHasta] = useState<string>(hoyAR);
  const [tipo, setTipo] = useState<FiltroTipo>('todos');
  const [search, setSearch] = useState('');

  const anulacionesQuery = useAnulacionesList({
    desde,
    hasta,
    tipo,
  });

  const rows = useMemo(() => {
    const data = anulacionesQuery.data ?? [];
    const q = search.trim().toLowerCase();
    if (q === '') return data;
    return data.filter(
      (r) =>
        r.referencia.toLowerCase().includes(q) ||
        (r.detalle?.toLowerCase().includes(q) ?? false) ||
        (r.motivo?.toLowerCase().includes(q) ?? false) ||
        r.usuario_nombre.toLowerCase().includes(q)
    );
  }, [anulacionesQuery.data, search]);

  const totalAnulado = useMemo(
    () => rows.reduce((acc, r) => acc + r.monto, 0),
    [rows]
  );

  const paginacion = useClientPagination(rows, 25);

  function setRangoHoy() {
    const h = hoyAR();
    setDesde(h);
    setHasta(h);
  }

  function setRangoMes() {
    setDesde(inicioMesAR());
    setHasta(hoyAR());
  }

  async function handleExportExcel() {
    if (rows.length === 0) return;
    const XLSX = await import('xlsx');
    const headers = [
      'Fecha y Hora',
      'Tipo',
      'Referencia',
      'Detalle',
      'Motivo',
      'Medio de pago',
      'Monto',
      'Usuario',
    ];
    const data = rows.map((r) => [
      fmtFechaHora(r.fecha_hora),
      TIPO_LABELS[r.tipo]?.label ?? r.tipo,
      r.referencia,
      r.detalle ?? '',
      r.motivo ?? '',
      r.medio_pago ? (MEDIO_LABELS[r.medio_pago] ?? r.medio_pago) : '',
      r.monto,
      r.usuario_nombre,
    ]);
    data.push(['', '', '', '', 'TOTAL ANULADO', '', totalAnulado, '']);
    const ws = XLSX.utils.aoa_to_sheet([headers, ...data]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Anulaciones');
    XLSX.writeFile(wb, `anulaciones_${desde}_${hasta}.xlsx`);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Ban className="h-5 w-5 text-primary" />
            Anulaciones y correcciones
          </h2>
          <p className="text-sm text-muted-foreground">
            Seguimiento de todo lo anulado o corregido: ventas, cobros de turno y clase,
            gastos y pagos a proveedores. Solo registro — no suma a los ingresos.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleExportExcel}
          disabled={rows.length === 0}
          className="gap-1.5"
        >
          <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
          <span>Exportar Excel</span>
        </Button>
      </div>

      {/* KPI */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              Movimientos anulados
            </span>
            <Ban className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight text-foreground">
            {rows.length}
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            En el período seleccionado
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <div className="flex items-center justify-between text-muted-foreground">
            <span className="text-xs font-medium uppercase tracking-wider">
              Total anulado
            </span>
            <Ban className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-2 text-2xl font-bold tracking-tight text-rose-600 dark:text-rose-400">
            {fmtMoney(totalAnulado)}
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Suma de montos revertidos
          </p>
        </div>
      </div>

      {/* Filtros */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5 items-end pt-2 border-t border-border/60">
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
            <Label className="text-xs">Tipo</Label>
            <select
              value={tipo}
              onChange={(e) => setTipo(e.target.value as FiltroTipo)}
              className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="todos">Todos los tipos</option>
              <option value="venta_anulada">Ventas anuladas</option>
              <option value="venta_correccion">Correcciones de venta</option>
              <option value="cobro_turno">Cobros de turno</option>
              <option value="cobro_clase">Cobros de clase</option>
              <option value="gasto">Gastos</option>
              <option value="pago_cuota">Pagos CxP</option>
            </select>
          </div>
          <div className="space-y-1 lg:col-span-2">
            <Label className="text-xs">Búsqueda rápida</Label>
            <div className="relative">
              <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                type="text"
                placeholder="Referencia, motivo, usuario..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-8 pl-8 text-xs"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Tabla */}
      <div className="rounded-xl border border-border bg-card shadow-sm overflow-hidden">
        {anulacionesQuery.isLoading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" />
            <span className="text-sm">Cargando anulaciones...</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
            <Ban className="h-8 w-8 opacity-40" />
            <p className="text-sm">No hay anulaciones en este período.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  <th className="px-4 py-3">Fecha y Hora</th>
                  <th className="px-4 py-3">Tipo</th>
                  <th className="px-4 py-3">Referencia</th>
                  <th className="px-4 py-3">Detalle</th>
                  <th className="px-4 py-3">Motivo</th>
                  <th className="px-4 py-3">Medio</th>
                  <th className="px-4 py-3 text-right">Monto</th>
                  <th className="px-4 py-3">Usuario</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {paginacion.pageItems.map((r) => (
                  <tr key={r.id} className="hover:bg-muted/30 transition-colors">
                    <td className="px-4 py-3 whitespace-nowrap text-xs text-muted-foreground">
                      {fmtFechaHora(r.fecha_hora)}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium',
                          TIPO_LABELS[r.tipo]?.badgeClass ?? 'bg-muted text-muted-foreground'
                        )}
                      >
                        {TIPO_LABELS[r.tipo]?.label ?? r.tipo}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-foreground whitespace-nowrap">
                      {r.referencia}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground max-w-[220px] truncate">
                      {r.detalle ?? '—'}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground max-w-[200px] truncate">
                      {r.motivo ?? '—'}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground whitespace-nowrap">
                      {r.medio_pago ? (MEDIO_LABELS[r.medio_pago] ?? r.medio_pago) : '—'}
                    </td>
                    <td className="px-4 py-3 text-right text-xs font-semibold text-rose-600 dark:text-rose-400 whitespace-nowrap">
                      {fmtMoney(r.monto)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <User className="h-3 w-3" />
                        <span className="truncate max-w-[140px]">{r.usuario_nombre}</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-border bg-muted/30">
                  <td colSpan={6} className="px-4 py-3 text-xs font-medium text-muted-foreground">
                    Total ({rows.length} movimientos)
                  </td>
                  <td className="px-4 py-3 text-right text-sm font-bold text-rose-600 dark:text-rose-400">
                    {fmtMoney(totalAnulado)}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
            <DataPagination pagination={paginacion} className="px-4" />
          </div>
        )}
      </div>
    </div>
  );
}
