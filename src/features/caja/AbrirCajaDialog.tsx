import { useEffect, useState, type FormEvent } from 'react';
import { z } from 'zod';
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
import { useAbrirCaja } from './hooks/useAbrirCaja';
import { useUltimoArqueo } from './hooks/useUltimoArqueo';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const fechaCortaFmt = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

interface AbrirCajaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const abrirCajaSchema = z.object({
  montoApertura: z
    .number({ invalid_type_error: 'Ingresá un número válido.' })
    .nonnegative('El monto no puede ser negativo.'),
});

/**
 * Modal de apertura de caja. Pide el monto inicial (puede ser 0).
 *
 * Quién puede abrir: admin O vendedor (gate enforced server-side por
 * `fn_abrir_caja` — corrección 1 del plan).
 */
export function AbrirCajaDialog({ open, onOpenChange }: AbrirCajaDialogProps) {
  const abrirMutation = useAbrirCaja();
  const ultimoArqueoQuery = useUltimoArqueo();
  const [montoStr, setMontoStr] = useState('');
  const [errorMonto, setErrorMonto] = useState<string | null>(null);
  const [errorForm, setErrorForm] = useState<string | null>(null);

  const pending = abrirMutation.isPending;

  useEffect(() => {
    if (open) {
      // Pre-cargar con lo que quedó del último arqueo (contado − salida).
      const pasa = ultimoArqueoQuery.data?.efectivo_contado;
      const salida = ultimoArqueoQuery.data?.salida_efectivo;
      setMontoStr(
        pasa != null
          ? String(Math.max(0, Number(pasa) - Number(salida ?? 0)))
          : '',
      );
      setErrorMonto(null);
      setErrorForm(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function handleOpenChange(next: boolean): void {
    if (pending) return;
    onOpenChange(next);
  }

  // Validación contra el último arqueo: si el monto declarado no coincide
  // con el efectivo contado del cierre anterior, avisar (no bloquea).
  const ultimo = ultimoArqueoQuery.data ?? null;
  // 0190: lo que "pasa" a la próxima caja = contado − salida (retiro/depósito).
  const efectivoQuePasa =
    ultimo?.efectivo_contado != null
      ? Math.max(
          0,
          Number(ultimo.efectivo_contado) - Number(ultimo.salida_efectivo ?? 0),
        )
      : null;
  const montoNum = montoStr.trim() === '' ? null : Number(montoStr);
  const diffApertura =
    efectivoQuePasa !== null &&
    montoNum !== null &&
    !isNaN(montoNum)
      ? Number((montoNum - efectivoQuePasa).toFixed(2))
      : null;
  const avisoApertura =
    diffApertura !== null && Math.abs(diffApertura) > 0.01 ? diffApertura : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrorMonto(null);
    setErrorForm(null);

    const montoNum = montoStr.trim() === '' ? NaN : Number(montoStr);
    const parsed = abrirCajaSchema.safeParse({ montoApertura: montoNum });
    if (!parsed.success) {
      setErrorMonto(
        parsed.error.issues[0]?.message ?? 'Monto inválido.',
      );
      return;
    }

    try {
      await abrirMutation.mutateAsync({ montoApertura: parsed.data.montoApertura });
      onOpenChange(false);
    } catch (err) {
      setErrorForm(
        err instanceof Error ? err.message : 'No pudimos abrir la caja.',
      );
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Abrir caja del día</DialogTitle>
          <DialogDescription>
            Ingresá el monto en efectivo con el que arrancás la jornada
            (puede ser 0 si no hay fondo inicial).
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-1">
            <Label htmlFor="abrir-caja-monto">Monto de apertura</Label>
            <Input
              id="abrir-caja-monto"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={montoStr}
              onChange={(e) => setMontoStr(e.target.value)}
              disabled={pending}
              autoFocus
              placeholder="0.00"
              aria-invalid={!!errorMonto}
            />
            {errorMonto && (
              <p role="alert" className="text-xs text-destructive">
                {errorMonto}
              </p>
            )}
          </div>

          {/* Validación contra el último arqueo */}
          {ultimo && ultimo.efectivo_contado != null && (
            <div className="rounded-md border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground">
              <p>
                Último arqueo ({fechaCortaFmt.format(new Date(ultimo.cerrada_en!))}):
                contado{' '}
                <span className="font-medium text-foreground">
                  {currencyFmt.format(Number(ultimo.efectivo_contado))}
                </span>
                {Number(ultimo.salida_efectivo ?? 0) > 0 && (
                  <>
                    {' '}− salió{' '}
                    <span className="font-medium text-foreground">
                      {currencyFmt.format(Number(ultimo.salida_efectivo))}
                    </span>{' '}
                    ({ultimo.salida_efectivo_accion === 'retiro'
                      ? 'retiro'
                      : 'depósito'})
                  </>
                )}
                {' '}→ queda{' '}
                <span className="font-medium text-foreground">
                  {efectivoQuePasa !== null
                    ? currencyFmt.format(efectivoQuePasa)
                    : '—'}
                </span>{' '}
                para esta caja.
              </p>
              {avisoApertura !== null ? (
                <p className="mt-1 font-medium text-amber-600">
                  El monto declarado difiere en{' '}
                  {avisoApertura > 0 ? '+' : '−'}
                  {currencyFmt.format(Math.abs(avisoApertura))} de lo que
                  quedó del último arqueo — verificá que el fondo sea el
                  correcto.
                </p>
              ) : (
                montoNum !== null &&
                !isNaN(montoNum) && (
                  <p className="mt-1 text-emerald-600">
                    Coincide con lo que quedó del último arqueo.
                  </p>
                )
              )}
            </div>
          )}

          {errorForm && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
            >
              {errorForm}
            </div>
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
              {pending ? 'Abriendo…' : 'Abrir caja'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
