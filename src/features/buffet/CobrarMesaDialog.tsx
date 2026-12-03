import { useMemo, useState, type FormEvent } from 'react';
import { Banknote, User } from 'lucide-react';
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
import type { Jugador } from '@/types/database';
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import { useJugadores } from '@/features/reservas/hooks/useJugadores';
import {
  mesaCobrado,
  mesaPendiente,
  mesaTotal,
  useCobrarMesa,
  type BuffetMesa,
} from './hooks/useMesasBuffet';
import { mapCuentaTipoToMedio } from './cuentaMedios';
import { JugadorSearchInput } from './CerrarVentaDialog';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

type DestinoCobro = 'cuenta' | 'cta_cte';

interface CobrarMesaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mesa: BuffetMesa | null;
}

/**
 * Abono parcial sobre una mesa abierta. El cobro impacta caja y cuentas
 * en el momento (turno_caja_id propio) — la mesa puede seguir abierta
 * o cerrarse otro día sin que la plata se pierda del arqueo.
 */
export function CobrarMesaDialog({
  open,
  onOpenChange,
  mesa,
}: CobrarMesaDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        {mesa && (
          <CobrarMesaBody
            key={`cobrar-${mesa.id}-${open}`}
            mesa={mesa}
            onDone={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function CobrarMesaBody({
  mesa,
  onDone,
}: {
  mesa: BuffetMesa;
  onDone: () => void;
}) {
  const total = mesaTotal(mesa);
  const abonado = mesaCobrado(mesa);
  const pendiente = mesaPendiente(mesa);

  const [montoStr, setMontoStr] = useState(() =>
    pendiente > 0 ? pendiente.toFixed(2) : '',
  );
  const [destino, setDestino] = useState<DestinoCobro>('cuenta');
  const [cuentaId, setCuentaId] = useState<number | null>(null);
  const [jugador, setJugador] = useState<Jugador | null>(null);
  const [obs, setObs] = useState('');
  const [error, setError] = useState<string | null>(null);

  const cuentasQuery = useCuentas();
  const cuentasActivas = useMemo(() => {
    const list = (cuentasQuery.data ?? []).filter((c) => c.activa);
    return [...list].sort((a, b) => {
      if (a.es_caja_fisica || a.tipo === 'efectivo') return -1;
      if (b.es_caja_fisica || b.tipo === 'efectivo') return 1;
      return a.nombre.localeCompare(b.nombre);
    });
  }, [cuentasQuery.data]);

  const cuentaDefault = cuentasActivas[0] ?? null;
  const cuentaSel = cuentasActivas.find((c) => c.id === cuentaId) ?? cuentaDefault;

  const jugadoresQuery = useJugadores();
  const jugadores = jugadoresQuery.data ?? [];

  const cobrarMutation = useCobrarMesa();
  const isPending = cobrarMutation.isPending;

  const montoNum = useMemo(() => {
    const v = parseFloat(montoStr.replace(',', '.'));
    return isNaN(v) ? 0 : v;
  }, [montoStr]);

  async function handleSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setError(null);

    if (pendiente <= 0.01) {
      setError('La mesa ya está paga: no hay saldo para cobrar.');
      return;
    }
    if (montoNum <= 0) {
      setError('Ingresá un monto mayor a 0.');
      return;
    }
    if (montoNum > pendiente + 0.01) {
      setError(
        `El cobro (${currencyFmt.format(montoNum)}) supera el saldo pendiente (${currencyFmt.format(pendiente)}).`,
      );
      return;
    }
    if (destino === 'cta_cte' && !jugador) {
      setError('La Cuenta Corriente requiere elegir un jugador registrado.');
      return;
    }

    try {
      await cobrarMutation.mutateAsync({
        mesaId: mesa.id,
        monto: Number(montoNum.toFixed(2)),
        medioPago:
          destino === 'cta_cte'
            ? 'cuenta_corriente'
            : cuentaSel
              ? mapCuentaTipoToMedio(cuentaSel)
              : 'efectivo',
        cuentaId: destino === 'cuenta' ? (cuentaSel?.id ?? null) : null,
        jugadorId: jugador?.id ?? null,
        observaciones: obs,
      });
      onDone();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'No pudimos registrar el cobro.',
      );
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Banknote className="h-5 w-5 text-primary" />
          Cobrar {mesa.nombre}
        </DialogTitle>
        <DialogDescription>
          Abono parcial: impacta la caja y las cuentas en el momento, aunque la
          mesa siga abierta.
        </DialogDescription>
      </DialogHeader>

      {/* Resumen total / abonado / pendiente */}
      <div className="grid grid-cols-3 gap-2 rounded-md border border-border bg-muted/20 p-2.5 text-center">
        <div>
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            Total
          </div>
          <div className="text-sm font-bold tabular-nums text-foreground">
            {currencyFmt.format(total)}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            Abonado
          </div>
          <div className="text-sm font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
            {currencyFmt.format(abonado)}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-semibold">
            Pendiente
          </div>
          <div
            className={cn(
              'text-sm font-bold tabular-nums',
              pendiente > 0.01
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-emerald-600 dark:text-emerald-400',
            )}
          >
            {currencyFmt.format(pendiente)}
          </div>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="cobro-mesa-monto">Monto a cobrar</Label>
        <div className="flex gap-2">
          <Input
            id="cobro-mesa-monto"
            type="text"
            inputMode="decimal"
            value={montoStr}
            onChange={(e) => setMontoStr(e.target.value)}
            placeholder="0,00"
            disabled={isPending}
            className="tabular-nums"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isPending || pendiente <= 0}
            onClick={() => setMontoStr(pendiente.toFixed(2))}
            className="shrink-0"
          >
            Todo
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <Label>¿Dónde se acredita?</Label>
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              { key: 'cuenta', label: 'Cuenta / Medio' },
              { key: 'cta_cte', label: 'Cta. Cte. jugador' },
            ] as const
          ).map((op) => (
            <button
              key={op.key}
              type="button"
              onClick={() => setDestino(op.key)}
              disabled={isPending}
              className={cn(
                'rounded-lg border px-3 py-2 text-xs font-medium transition-colors',
                destino === op.key
                  ? 'border-primary bg-primary/10 text-foreground'
                  : 'border-border text-muted-foreground hover:text-foreground',
              )}
            >
              {op.label}
            </button>
          ))}
        </div>

        {destino === 'cuenta' ? (
          <select
            value={cuentaSel?.id ?? ''}
            onChange={(e) => setCuentaId(Number(e.target.value))}
            disabled={isPending || cuentasActivas.length === 0}
            className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm"
          >
            {cuentasActivas.map((c) => (
              <option key={c.id} value={c.id}>
                {c.nombre}
                {c.es_caja_fisica ? ' (caja)' : ''}
              </option>
            ))}
          </select>
        ) : (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <User className="h-3.5 w-3.5" />
              Se debita de la cuenta corriente del jugador
            </div>
            <JugadorSearchInput
              jugador={jugador}
              onSelect={setJugador}
              jugadores={jugadores}
              disabled={isPending}
            />
          </div>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="cobro-mesa-obs">Observación (opcional)</Label>
        <Input
          id="cobro-mesa-obs"
          type="text"
          value={obs}
          onChange={(e) => setObs(e.target.value)}
          placeholder="Ej. adelantó la mitad"
          disabled={isPending}
          maxLength={200}
        />
      </div>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={isPending}>
          Cancelar
        </Button>
        <Button type="submit" disabled={isPending || montoNum <= 0}>
          {isPending
            ? 'Cobrando…'
            : `Cobrar ${montoNum > 0 ? currencyFmt.format(montoNum) : ''}`}
        </Button>
      </DialogFooter>
    </form>
  );
}
