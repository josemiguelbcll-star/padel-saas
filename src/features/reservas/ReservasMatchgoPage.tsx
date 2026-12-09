import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarDays,
  CheckCircle2,
  Clock,
  Loader2,
  MessageCircle,
  Search,
  Smartphone,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import type { EstadoReserva } from '@/types/database';
import {
  esPendienteAprobacion,
  labelMetodoPreReserva,
  labelMpEstado,
  mpPreReservaVencida,
  nombreReservaMatchgo,
  puedeConfirmarReserva,
  telefonoReservaMatchgo,
  useComprobantesMatchgo,
  useConfirmarReservaMatchgo,
  useRechazarReservaMatchgo,
  useReservasMatchgo,
  useReservasMatchgoRealtime,
  type ReservaMatchgo,
} from './hooks/useReservasMatchgo';
import { formatearFechaAmigable } from './utils/fechaUtils';
import { formatearHora } from './utils/horaUtils';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const ESTADO_LABEL: Record<EstadoReserva, string> = {
  pendiente: 'Pendiente',
  senada: 'Señada',
  pagada: 'Pagada',
  jugada: 'Jugada',
  cancelada: 'Cancelada',
};

const ESTADO_COLOR: Record<EstadoReserva, string> = {
  pendiente: 'bg-slate-100 text-slate-600 border-slate-200',
  senada: 'bg-amber-50 text-amber-700 border-amber-200',
  pagada: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  jugada: 'bg-blue-50 text-blue-700 border-blue-200',
  cancelada: 'bg-red-50 text-red-600 border-red-200',
};

type TabKey = 'pendientes' | 'senas' | 'todas';

function Badge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
        className,
      )}
    >
      {children}
    </span>
  );
}

function VenceEn({ iso }: { iso: string }) {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return <span className="text-red-600 font-medium">vencido</span>;
  const hs = Math.floor(ms / 3_600_000);
  const min = Math.floor((ms % 3_600_000) / 60_000);
  return (
    <span className="text-slate-500">
      vence en {hs > 0 ? `${hs}h ` : ''}{min}m
    </span>
  );
}

/** Link directo de WhatsApp al jugador con un mensaje contextual de la reserva. */
function whatsappLink(r: ReservaMatchgo, clubNombre: string | undefined): string | null {
  const tel = telefonoReservaMatchgo(r)?.replace(/[^0-9]/g, '');
  if (!tel) return null;
  const msg =
    `Hola ${nombreReservaMatchgo(r)}, te escribimos de ${clubNombre ?? 'nuestro club'} ` +
    `por tu reserva del ${formatearFechaAmigable(r.fecha)} a las ${formatearHora(r.hora_inicio)} ` +
    `en ${r.cancha?.nombre ?? 'la cancha'}. ¡Te esperamos!`;
  return `https://wa.me/${tel}?text=${encodeURIComponent(msg)}`;
}

export function ReservasMatchgoPage() {
  const { user, club } = useSession();
  const canEditar = getPermiso(user, 'reservas', 'editar');
  const { data: reservas = [], isLoading, error, refetch, isFetching } =
    useReservasMatchgo();
  useReservasMatchgoRealtime();
  const confirmarMutation = useConfirmarReservaMatchgo();
  const rechazarMutation = useRechazarReservaMatchgo();

  const [tab, setTab] = useState<TabKey>('pendientes');
  const [busqueda, setBusqueda] = useState('');
  const [filtroEstado, setFiltroEstado] = useState<'todas' | EstadoReserva>('todas');
  const [filtroMetodo, setFiltroMetodo] = useState<'todos' | 'transferencia' | 'mercadopago'>('todos');
  const [accionError, setAccionError] = useState<string | null>(null);
  const [confirmandoId, setConfirmandoId] = useState<number | null>(null);

  const pendientes = useMemo(
    () =>
      reservas
        .filter(esPendienteAprobacion)
        .sort(
          (a, b) =>
            a.fecha.localeCompare(b.fecha) || a.hora_inicio.localeCompare(b.hora_inicio),
        ),
    [reservas],
  );

  const senas = useMemo(
    () =>
      reservas
        .filter((r) => r.monto_sena > 0 || r.monto_pagado > 0)
        .sort((a, b) => b.fecha.localeCompare(a.fecha)),
    [reservas],
  );

  const todas = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    return reservas
      .filter((r) => {
        if (filtroEstado !== 'todas' && r.estado !== filtroEstado) return false;
        if (filtroMetodo !== 'todos' && r.metodo_pago_pre_reserva !== filtroMetodo) return false;
        if (q) {
          const nombre = nombreReservaMatchgo(r).toLowerCase();
          const tel = (telefonoReservaMatchgo(r) ?? '').toLowerCase();
          if (!nombre.includes(q) && !tel.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => b.fecha.localeCompare(a.fecha) || b.hora_inicio.localeCompare(a.hora_inicio));
  }, [reservas, busqueda, filtroEstado, filtroMetodo]);

  async function handleConfirmar(r: ReservaMatchgo): Promise<void> {
    setAccionError(null);
    setConfirmandoId(r.id);
    try {
      await confirmarMutation.mutateAsync(r.id);
    } catch (err) {
      setAccionError(err instanceof Error ? err.message : 'No pudimos confirmar el turno.');
    } finally {
      setConfirmandoId(null);
    }
  }

  async function handleRechazar(r: ReservaMatchgo): Promise<void> {
    setAccionError(null);
    const ok = window.confirm(
      `¿Rechazar la reserva de ${nombreReservaMatchgo(r)} (${formatearFechaAmigable(r.fecha)} ${formatearHora(r.hora_inicio)})?`,
    );
    if (!ok) return;
    try {
      await rechazarMutation.mutateAsync(r.id);
    } catch (err) {
      setAccionError(err instanceof Error ? err.message : 'No pudimos rechazar la reserva.');
    }
  }

  const tabs: { key: TabKey; label: string; count: number }[] = [
    { key: 'pendientes', label: 'Pendientes de aprobación', count: pendientes.length },
    { key: 'senas', label: 'Señas', count: senas.length },
    { key: 'todas', label: 'Todas', count: reservas.length },
  ];

  const lista = tab === 'pendientes' ? pendientes : tab === 'senas' ? senas : todas;

  // Comprobantes de pago subidos por los jugadores (seña por fuera del sistema).
  const reservaIds = useMemo(() => lista.map((r) => r.id), [lista]);
  const { data: comprobantes = [] } = useComprobantesMatchgo(reservaIds);
  const comprobantesPorReserva = useMemo(() => {
    const m = new Map<number, typeof comprobantes>();
    for (const c of comprobantes) {
      const arr = m.get(c.reserva_id) ?? [];
      arr.push(c);
      m.set(c.reserva_id, arr);
    }
    return m;
  }, [comprobantes]);

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-slate-900">
            <Smartphone className="h-5 w-5 text-emerald-600" />
            Reservas MatchGo
          </h1>
          <p className="text-sm text-slate-500">
            Reservas, pre-reservas y señas originadas desde la app del jugador.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void refetch()}
          disabled={isFetching}
        >
          <Loader2 className={cn('mr-1 h-4 w-4', isFetching && 'animate-spin')} />
          Actualizar
        </Button>
      </div>

      {accionError && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {accionError}
        </div>
      )}

      <div className="flex gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={cn(
              'flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
              tab === t.key
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-500 hover:text-slate-700',
            )}
          >
            {t.label}
            <span
              className={cn(
                'ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs',
                tab === t.key ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-500',
              )}
            >
              {t.count}
            </span>
          </button>
        ))}
      </div>

      {tab === 'todas' && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-52 flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <Input
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Buscar por nombre o teléfono…"
              className="pl-9"
            />
          </div>
          <select
            value={filtroEstado}
            onChange={(e) => setFiltroEstado(e.target.value as typeof filtroEstado)}
            className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700"
          >
            <option value="todas">Todos los estados</option>
            {Object.entries(ESTADO_LABEL).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
          <select
            value={filtroMetodo}
            onChange={(e) => setFiltroMetodo(e.target.value as typeof filtroMetodo)}
            className="h-10 rounded-md border border-slate-200 bg-white px-3 text-sm text-slate-700"
          >
            <option value="todos">Todos los métodos</option>
            <option value="transferencia">Transferencia</option>
            <option value="mercadopago">Mercado Pago</option>
          </select>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-16 text-slate-400">
          <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Cargando reservas…
        </div>
      ) : error ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-6 text-center text-sm text-red-700">
          {error.message}
        </div>
      ) : lista.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-12 text-center text-sm text-slate-500">
          {tab === 'pendientes'
            ? 'No hay reservas pendientes de aprobación. 🎉'
            : tab === 'senas'
              ? 'Todavía no hay señas registradas.'
              : 'No hay reservas originadas en MatchGo.'}
        </div>
      ) : (
        <div className="space-y-3">
          {lista.map((r) => {
            const pendiente = esPendienteAprobacion(r);
            const confirmable = puedeConfirmarReserva(r);
            const mpLabel = labelMpEstado(r);
            const tel = telefonoReservaMatchgo(r);
            const wa = whatsappLink(r, club?.nombre);
            const comps = comprobantesPorReserva.get(r.id) ?? [];
            return (
              <article
                key={r.id}
                className={cn(
                  'rounded-xl border bg-white p-4 shadow-sm transition-shadow hover:shadow-md',
                  pendiente ? 'border-amber-300' : 'border-slate-200',
                )}
              >
                {/* Encabezado: fecha/hora + cancha + badges */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-900">
                      {formatearFechaAmigable(r.fecha)}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-slate-500">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" />
                        {formatearHora(r.hora_inicio)} – {formatearHora(r.hora_fin)}
                      </span>
                      <span className="text-slate-300">·</span>
                      <span>
                        {r.cancha?.nombre ?? 'Cancha'}
                        {r.duracion_min ? ` (${r.duracion_min}')` : ''}
                      </span>
                    </div>
                    {r.mp_expira_en && r.mp_estado === 'pre_reserva' && (
                      <div className="mt-1 text-xs">
                        <VenceEn iso={r.mp_expira_en} />
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap justify-end gap-1.5">
                    <Badge className={ESTADO_COLOR[r.estado]}>{ESTADO_LABEL[r.estado]}</Badge>
                    {pendiente && (
                      <Badge className="border-orange-200 bg-orange-50 text-orange-700">
                        Por aprobar
                      </Badge>
                    )}
                    {mpLabel && (
                      <Badge
                        className={cn(
                          mpPreReservaVencida(r) || r.mp_estado === 'pago_tardio'
                            ? 'border-red-200 bg-red-50 text-red-600'
                            : 'border-blue-200 bg-blue-50 text-blue-600',
                        )}
                      >
                        {mpLabel}
                      </Badge>
                    )}
                    {pendiente && r.metodo_pago_pre_reserva === 'transferencia' && (
                      <Badge className="border-amber-200 bg-amber-50 text-amber-700">
                        Verificar seña
                      </Badge>
                    )}
                  </div>
                </div>

                {/* Cuerpo: jugador + método/montos + comprobantes */}
                <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]">
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-medium text-slate-900">{nombreReservaMatchgo(r)}</span>
                      {tel && <span className="text-xs text-slate-500">{tel}</span>}
                    </div>
                    <div className="text-xs text-slate-500">
                      {labelMetodoPreReserva(r)}
                      {r.monto_sena > 0 && (
                        <> · seña {currencyFmt.format(Number(r.monto_sena))}</>
                      )}
                    </div>
                    {comps.length > 0 && (
                      <div className="flex items-center gap-1.5 pt-0.5">
                        {comps.slice(0, 4).map((c) => (
                          <a
                            key={c.id}
                            href={c.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block h-12 w-12 overflow-hidden rounded-lg border border-slate-200 bg-slate-50"
                            title="Ver comprobante"
                          >
                            {c.mime_type?.startsWith('image/') ? (
                              <img src={c.url} alt="Comprobante" className="h-full w-full object-cover" />
                            ) : (
                              <span className="flex h-full w-full items-center justify-center text-[9px] font-bold text-slate-500">
                                PDF
                              </span>
                            )}
                          </a>
                        ))}
                        {comps.length > 4 && (
                          <span className="text-xs text-slate-400">+{comps.length - 4}</span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">Total</div>
                    <div className="text-base font-bold text-slate-900">
                      {currencyFmt.format(Number(r.monto_total))}
                    </div>
                    <div className="text-xs text-slate-500">
                      pagado{' '}
                      <span className="font-semibold text-emerald-700">
                        {currencyFmt.format(Number(r.monto_pagado))}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Acciones */}
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                  {wa && (
                    <a
                      href={wa}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-3 text-xs font-medium text-emerald-700 transition hover:bg-emerald-100"
                      title={tel ? `WhatsApp ${tel}` : 'WhatsApp'}
                    >
                      <MessageCircle className="h-3.5 w-3.5" />
                      WhatsApp
                    </a>
                  )}
                  <Button variant="outline" size="sm" asChild>
                    <Link to={`/app/reservas?fecha=${r.fecha}`}>
                      <CalendarDays className="mr-1 h-3.5 w-3.5" />
                      Ver en grilla
                    </Link>
                  </Button>
                  <div className="ml-auto flex items-center gap-2">
                    {pendiente && canEditar && (
                      <>
                        {confirmable && (
                          <Button
                            size="sm"
                            disabled={confirmandoId === r.id}
                            onClick={() => void handleConfirmar(r)}
                          >
                            {confirmandoId === r.id ? (
                              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                            )}
                            Aprobar y confirmar
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          className="text-red-600 hover:bg-red-50"
                          disabled={rechazarMutation.isPending}
                          onClick={() => void handleRechazar(r)}
                        >
                          <XCircle className="mr-1 h-3.5 w-3.5" />
                          Rechazar
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
