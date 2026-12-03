import { useEffect, useState, type FormEvent } from 'react';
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
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import { useRegistrarRetiro } from './hooks/useRetiros';

interface NuevoRetiroDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Registro de un retiro. Si se elige cuenta de origen, genera un
 * movimiento en el libro mayor de cuentas (resta su saldo — se ve en
 * Movimientos de cuentas) y resta en el EERR como línea "Retiros"
 * debajo del Resultado neto.
 */
export function NuevoRetiroDialog({ open, onOpenChange }: NuevoRetiroDialogProps) {
  const registrar = useRegistrarRetiro();
  const cuentasQuery = useCuentas();
  const [montoStr, setMontoStr] = useState('');
  const [motivo, setMotivo] = useState('');
  const [fecha, setFecha] = useState('');
  const [cuentaId, setCuentaId] = useState<number | null>(null);
  const [observaciones, setObservaciones] = useState('');
  const [error, setError] = useState<string | null>(null);

  const pending = registrar.isPending;
  const cuentasActivas = (cuentasQuery.data ?? []).filter((c) => c.activa);

  useEffect(() => {
    if (open) {
      setMontoStr('');
      setMotivo('');
      setFecha(new Date().toISOString().slice(0, 10));
      setCuentaId(null);
      setObservaciones('');
      setError(null);
    }
  }, [open]);

  function handleOpenChange(next: boolean): void {
    if (pending) return;
    onOpenChange(next);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);

    const monto = montoStr.trim() === '' ? NaN : Number(montoStr);
    if (isNaN(monto) || monto <= 0) {
      setError('Ingresá un monto mayor a 0.');
      return;
    }
    if (motivo.trim() === '') {
      setError('Indicá el motivo del retiro.');
      return;
    }

    try {
      await registrar.mutateAsync({
        monto,
        motivo: motivo.trim(),
        fecha: fecha || null,
        cuenta_id: cuentaId,
        observaciones: observaciones.trim() || null,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No pudimos registrar el retiro.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Registrar retiro</DialogTitle>
          <DialogDescription>
            Si elegís una cuenta de origen, el retiro resta del saldo de esa
            cuenta (visible en Movimientos de cuentas) y del Resultado final
            del club en el estado de resultados.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="retiro-monto">Monto</Label>
              <Input
                id="retiro-monto"
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0"
                value={montoStr}
                onChange={(e) => setMontoStr(e.target.value)}
                disabled={pending}
                autoFocus
                placeholder="0.00"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="retiro-fecha">Fecha</Label>
              <Input
                id="retiro-fecha"
                type="date"
                value={fecha}
                onChange={(e) => setFecha(e.target.value)}
                disabled={pending}
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="retiro-motivo">Motivo</Label>
            <Input
              id="retiro-motivo"
              value={motivo}
              onChange={(e) => setMotivo(e.target.value)}
              disabled={pending}
              maxLength={200}
              placeholder="Ej: retiro de utilidades, pago al dueño…"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor="retiro-cuenta">Cuenta de origen (opcional)</Label>
            <select
              id="retiro-cuenta"
              value={cuentaId ?? ''}
              onChange={(e) =>
                setCuentaId(e.target.value === '' ? null : Number(e.target.value))
              }
              disabled={pending}
              className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">Sin cuenta asignada</option>
              {cuentasActivas.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.nombre}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <Label htmlFor="retiro-obs">Observación (opcional)</Label>
            <Input
              id="retiro-obs"
              value={observaciones}
              onChange={(e) => setObservaciones(e.target.value)}
              disabled={pending}
              maxLength={500}
              placeholder="Notas adicionales…"
            />
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => handleOpenChange(false)}
              disabled={pending}
            >
              Cancelar
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? 'Registrando…' : 'Registrar retiro'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
