import { useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  CheckCircle2,
  Wallet,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import type { CuentaCorrienteMovimiento, Jugador } from '@/types/database';
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import {
  useAnularMovimientoCC,
  useCobrarCuentaCorriente,
  useCuentaCorrienteMovimientos,
} from './hooks/useCuentaCorriente';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(n);
}

function fmtFechaHora(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface CuentaCorrienteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  jugador: Jugador | null;
  /** Reservas editar (admin/vendedor) — habilita cobrar y anular. */
  puedeGestionar: boolean;
}

/**
 * Cuenta corriente del jugador (0210): saldo acumulado, historial de
 * cargos/pagos y acciones de cobro y anulación. Los cargos nacen al
 * "cobrar a Cta. Cte." la parte de una persona en un turno.
 */
export function CuentaCorrienteDialog({
  open,
  onOpenChange,
  jugador,
  puedeGestionar,
}: CuentaCorrienteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        {jugador && (
          <CuentaCorrienteBody
            key={jugador.id}
            jugador={jugador}
            puedeGestionar={puedeGestionar}
            onDone={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CuentaCorrienteBody({
  jugador,
  puedeGestionar,
  onDone,
}: {
  jugador: Jugador;
  puedeGestionar: boolean;
  onDone: () => void;
}) {
  const movimientosQuery = useCuentaCorrienteMovimientos(jugador.id);
  const cuentasQuery = useCuentas();
  const cobrar = useCobrarCuentaCorriente();
  const anular = useAnularMovimientoCC();

  const [cobrando, setCobrando] = useState(false);
  const [montoStr, setMontoStr] = useState('');
  const [cuentaId, setCuentaId] = useState<number | null>(null);
  const [obs, setObs] = useState('');
  const [errorLocal, setErrorLocal] = useState<string | null>(null);

  const [anulandoId, setAnulandoId] = useState<number | null>(null);
  const [motivoAnulacion, setMotivoAnulacion] = useState('');

  const movimientos = useMemo(
    () => movimientosQuery.data ?? [],
    [movimientosQuery.data],
  );

  const cuentasActivas = useMemo(
    () => (cuentasQuery.data ?? []).filter((c) => c.activa),
    [cuentasQuery.data],
  );

  const { saldo, cargado } = useMemo(() => {
    let s = 0;
    for (const m of movimientos) {
      if (!m.activo) continue;
      s += m.tipo === 'cargo' ? Number(m.monto) : -Number(m.monto);
    }
    return { saldo: s, cargado: movimientos.length > 0 };
  }, [movimientos]);

  const nombreCuenta = useMemo(() => {
    const map = new Map(cuentasActivas.map((c) => [c.id, c.nombre]));
    return (id: number | null) => (id === null ? null : (map.get(id) ?? null));
  }, [cuentasActivas]);

  const anyPending = cobrar.isPending || anular.isPending;

  function abrirCobro(): void {
    setErrorLocal(null);
    setMontoStr(saldo > 0 ? String(saldo) : '');
    setCuentaId(cuentasActivas[0]?.id ?? null);
    setObs('');
    setCobrando(true);
  }

  async function handleCobrar(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setErrorLocal(null);
    const monto = Number(montoStr);
    if (!Number.isFinite(monto) || monto <= 0) {
      setErrorLocal('Ingresá un monto válido mayor a 0.');
      return;
    }
    if (cuentaId === null) {
      setErrorLocal('Elegí la cuenta destino del cobro.');
      return;
    }
    try {
      await cobrar.mutateAsync({
        jugador_id: jugador.id,
        monto,
        cuenta_id: cuentaId,
        observaciones: obs.trim() === '' ? null : obs.trim(),
      });
      setCobrando(false);
    } catch (err) {
      setErrorLocal(
        err instanceof Error ? err.message : 'No pudimos registrar el cobro.',
      );
    }
  }

  async function handleAnular(mov: CuentaCorrienteMovimiento): Promise<void> {
    setErrorLocal(null);
    try {
      await anular.mutateAsync({
        movimiento_id: mov.id,
        jugador_id: jugador.id,
        motivo: motivoAnulacion.trim() === '' ? null : motivoAnulacion.trim(),
      });
      setAnulandoId(null);
      setMotivoAnulacion('');
    } catch (err) {
      setErrorLocal(
        err instanceof Error ? err.message : 'No pudimos anular el movimiento.',
      );
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Wallet className="h-5 w-5 text-amber-500" />
          Cuenta corriente · {jugador.nombre}
        </DialogTitle>
        <DialogDescription>
          Deuda acumulada por turnos pasados a cuenta corriente. Los pagos se
          registran contra una cuenta del club.
        </DialogDescription>
      </DialogHeader>

      {/* Saldo */}
      <div className="rounded-lg border border-border bg-muted/30 p-3">
        {movimientosQuery.isLoading ? (
          <div className="h-8 animate-pulse rounded bg-muted" />
        ) : (
          <div className="flex items-end justify-between">
            <div>
              <div className="text-xs text-muted-foreground">Saldo actual</div>
              <div
                className={cn(
                  'text-2xl font-bold tabular-nums',
                  saldo > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-emerald-600 dark:text-emerald-400',
                )}
              >
                {fmtMoney(saldo)}
              </div>
            </div>
            {saldo > 0 && puedeGestionar && !cobrando && (
              <Button type="button" size="sm" onClick={abrirCobro}>
                Cobrar
              </Button>
            )}
          </div>
        )}
        {!movimientosQuery.isLoading && !cargado && (
          <p className="mt-1 text-xs text-muted-foreground">
            Sin movimientos todavía.
          </p>
        )}
        {saldo < 0 && (
          <p className="mt-1 text-xs text-muted-foreground">
            El jugador tiene saldo a favor (pagó de más).
          </p>
        )}
      </div>

      {/* Formulario de cobro */}
      {cobrando && (
        <form
          onSubmit={handleCobrar}
          className="space-y-2 rounded-md border border-primary/30 bg-background p-2.5"
          noValidate
        >
          <h5 className="text-xs font-semibold text-foreground">
            Cobrar cuenta corriente
          </h5>
          <div className="space-y-1">
            <Label htmlFor="cc-monto" className="text-xs">
              Monto a cobrar
            </Label>
            <Input
              id="cc-monto"
              type="number"
              inputMode="decimal"
              min="0.01"
              step="0.01"
              value={montoStr}
              onChange={(e) => setMontoStr(e.target.value)}
              disabled={anyPending}
              className="h-8 text-sm tabular-nums"
            />
            <p className="text-[11px] text-muted-foreground">
              Deuda total: <span className="tabular-nums">{fmtMoney(saldo)}</span>
            </p>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-semibold">Cuenta destino</Label>
            <div className="flex flex-wrap gap-1.5">
              {cuentasActivas.map((c) => {
                const sel = cuentaId === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setCuentaId(c.id)}
                    disabled={anyPending}
                    aria-pressed={sel}
                    className={cn(
                      'rounded-md border px-2.5 py-1 text-[11px] font-medium transition-all',
                      sel
                        ? 'border-primary bg-primary text-primary-foreground shadow-sm font-semibold'
                        : 'border-border bg-card text-foreground font-semibold shadow-2xs hover:bg-muted/80',
                    )}
                  >
                    {c.nombre}
                    {c.es_caja_fisica && (
                      <span className="ml-1 text-[9px] uppercase tracking-wider opacity-70">
                        caja
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {cuentasActivas.length === 0 && (
              <p className="text-[11px] text-destructive">
                No hay cuentas activas. Configuralas en Tesorería.
              </p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor="cc-obs" className="text-xs">
              Observación (opcional)
            </Label>
            <Input
              id="cc-obs"
              type="text"
              value={obs}
              onChange={(e) => setObs(e.target.value)}
              disabled={anyPending}
              maxLength={500}
              placeholder="Ej: pago de diciembre"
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
              onClick={() => setCobrando(false)}
              disabled={anyPending}
            >
              Cancelar
            </Button>
            <Button type="submit" size="sm" disabled={anyPending}>
              {cobrar.isPending ? 'Cobrando…' : 'Confirmar cobro'}
            </Button>
          </div>
        </form>
      )}

      {/* Historial */}
      <div className="space-y-1.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Historial
        </h4>
        {movimientosQuery.isLoading ? (
          <div className="space-y-1.5">
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-10 animate-pulse rounded-md border border-border bg-muted/40"
              />
            ))}
          </div>
        ) : movimientosQuery.error ? (
          <p className="text-xs text-destructive" role="alert">
            {movimientosQuery.error.message}
          </p>
        ) : movimientos.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Todavía no hay movimientos en la cuenta corriente.
          </p>
        ) : (
          <ul className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
            {movimientos.map((m) => {
              const esCargo = m.tipo === 'cargo';
              const cuenta = nombreCuenta(m.cuenta_id);
              return (
                <li
                  key={m.id}
                  className={cn(
                    'rounded-md border border-border bg-card px-2.5 py-1.5 text-xs',
                    !m.activo && 'opacity-60',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        'flex h-6 w-6 shrink-0 items-center justify-center rounded-full',
                        esCargo
                          ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                          : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
                      )}
                    >
                      {esCargo ? (
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      ) : (
                        <ArrowDownLeft className="h-3.5 w-3.5" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            'font-medium',
                            !m.activo && 'line-through',
                          )}
                        >
                          {m.concepto ?? (esCargo ? 'Cargo' : 'Pago')}
                        </span>
                        {!m.activo && (
                          <span className="rounded bg-destructive/10 px-1 py-0.5 text-[9px] font-semibold uppercase text-destructive">
                            Anulado
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {fmtFechaHora(m.fecha_hora)}
                        {cuenta ? ` · ${cuenta}` : ''}
                        {m.anulado_motivo && m.activo === false
                          ? ` · ${m.anulado_motivo}`
                          : ''}
                        {m.observaciones ? ` — ${m.observaciones}` : ''}
                      </div>
                    </div>
                    <span
                      className={cn(
                        'shrink-0 font-semibold tabular-nums',
                        esCargo
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-emerald-600 dark:text-emerald-400',
                        !m.activo && 'line-through',
                      )}
                    >
                      {esCargo ? '+' : '−'}
                      {fmtMoney(Number(m.monto))}
                    </span>
                    {puedeGestionar && m.activo && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label="Anular movimiento"
                        title="Anular movimiento"
                        onClick={() => {
                          setErrorLocal(null);
                          setAnulandoId(anulandoId === m.id ? null : m.id);
                          setMotivoAnulacion('');
                        }}
                        disabled={anyPending}
                      >
                        <Ban className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>

                  {anulandoId === m.id && (
                    <div className="mt-1.5 space-y-1.5 rounded border border-destructive/30 bg-destructive/5 p-2">
                      <p className="text-[11px] text-muted-foreground">
                        {esCargo
                          ? 'Se anula el cargo y la deuda vuelve a quedar pendiente en el turno.'
                          : 'Se anula el pago: la deuda vuelve a la cuenta corriente del jugador.'}
                      </p>
                      <Input
                        type="text"
                        value={motivoAnulacion}
                        onChange={(e) => setMotivoAnulacion(e.target.value)}
                        placeholder="Motivo de la anulación"
                        className="h-7 text-xs"
                        maxLength={300}
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => setAnulandoId(null)}
                          disabled={anyPending}
                        >
                          Cancelar
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => void handleAnular(m)}
                          disabled={anyPending}
                        >
                          {anular.isPending ? 'Anulando…' : 'Confirmar anulación'}
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {errorLocal && !cobrando && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{errorLocal}</span>
        </div>
      )}

      <div className="flex justify-end">
        <Button type="button" variant="outline" onClick={onDone}>
          <CheckCircle2 className="mr-1.5 h-4 w-4" />
          Cerrar
        </Button>
      </div>
    </>
  );
}
