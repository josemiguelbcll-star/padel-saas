import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertTriangle, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import type {
  CondicionFiscalClub,
  ProductoConStock,
} from '@/types/database';
import { useCompra } from './hooks/useCompra';
import { useInventarioProductos } from './hooks/useInventarioProductos';
import { useCorregirOC } from './hooks/useCorregirOC';
import type { RecibirOCItemInput } from './hooks/useRecibirOC';
import {
  computeItemCalc,
  makeUid,
  type ItemCalc,
  type ItemFormState,
} from './ocItems';
import { ItemsSection } from './RecibirOCDialog';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(n);
}

function makeEmptyItem(): ItemFormState {
  return {
    uid: makeUid(),
    producto_id: null,
    suelta: false,
    cantidad_bultos: '',
    unidades_por_bulto: '',
    costo_por_bulto: '',
    tasa_iva: '0',
  };
}

interface CorregirOCDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  compraId: number | null;
}

/**
 * Corrección de una OC ya recepcionada (0208). A diferencia de
 * RecibirOCDialog no pide fecha de recepción ni plan de pago: la
 * estructura de cuotas se conserva y la RPC redistribuye los montos.
 * Acá solo se corrigen los ítems (producto, cantidades, costos, IVA)
 * y el motivo queda en el libro compra_correcciones.
 */
export function CorregirOCDialog({
  open,
  onOpenChange,
  compraId,
}: CorregirOCDialogProps) {
  const detalleQuery = useCompra(open ? compraId : null);
  const productosQuery = useInventarioProductos();
  const corregir = useCorregirOC();

  const [items, setItems] = useState<ItemFormState[]>([]);
  const [motivo, setMotivo] = useState('');
  const [error, setError] = useState<string | null>(null);

  const pending = corregir.isPending;

  // Reset al abrir.
  useEffect(() => {
    if (!open) return;
    setError(null);
    setMotivo('');
    setItems([]);
  }, [open, compraId]);

  // Pre-llenar con los ítems REALES de la recepción (compra_items).
  useEffect(() => {
    if (!open) return;
    if (!detalleQuery.data) return;
    const prefill: ItemFormState[] = detalleQuery.data.items.map((it) => ({
      uid: makeUid(),
      producto_id: it.producto_id,
      suelta: it.unidades_por_bulto === 1,
      cantidad_bultos: String(it.cantidad_bultos),
      unidades_por_bulto:
        it.unidades_por_bulto === 1 ? '' : String(it.unidades_por_bulto),
      costo_por_bulto: String(it.costo_por_bulto),
      tasa_iva: String(it.tasa_iva ?? 0),
    }));
    setItems(prefill.length === 0 ? [makeEmptyItem()] : prefill);
  }, [open, detalleQuery.data]);

  const compra = detalleQuery.data?.compra ?? null;
  const proveedorNombre = detalleQuery.data?.proveedor_nombre ?? null;

  // El aviso de "cuotas pagas conservan su monto" solo aplica si la OC
  // realmente tiene plata comprometida (cuotas pagas o anticipo cargado).
  const hayCuotasComprometidas = useMemo(() => {
    const cuotas = detalleQuery.data?.gasto?.gasto_cuotas ?? [];
    return cuotas.some(
      (c) => c.es_anticipo || (c.fecha_pago !== null && c.fecha_pago !== undefined),
    );
  }, [detalleQuery.data]);

  const condicionFiscal: CondicionFiscalClub =
    (compra?.condicion_fiscal_club as CondicionFiscalClub | null) ??
    'monotributista';

  const productosDisponibles = useMemo(() => {
    if (!compra) return [];
    return (productosQuery.data ?? []).filter(
      (p) => p.activo && p.linea === compra.linea,
    );
  }, [productosQuery.data, compra]);

  const productosById = useMemo(() => {
    const m = new Map<number, ProductoConStock>();
    for (const p of productosQuery.data ?? []) m.set(p.id, p);
    return m;
  }, [productosQuery.data]);

  const idsYaUsados = useMemo(
    () =>
      new Set(
        items
          .map((i) => i.producto_id)
          .filter((id): id is number => id !== null),
      ),
    [items],
  );

  const itemCalcs = useMemo<ItemCalc[]>(
    () => items.map((it) => computeItemCalc(it, condicionFiscal)),
    [items, condicionFiscal],
  );

  const totales = useMemo(() => {
    let neto = 0, iva = 0, total = 0;
    for (const c of itemCalcs) {
      neto += c.subtotal_neto ?? 0;
      iva += c.subtotal_iva ?? 0;
      total += c.subtotal_total ?? 0;
    }
    return {
      neto: Math.round(neto * 100) / 100,
      iva: Math.round(iva * 100) / 100,
      total: Math.round(total * 100) / 100,
    };
  }, [itemCalcs]);

  const montoGasto = useMemo(
    () =>
      condicionFiscal === 'responsable_inscripto'
        ? totales.neto
        : totales.total,
    [condicionFiscal, totales],
  );

  const submitDisabledReason = useMemo(() => {
    if (items.length === 0) return 'Agregá al menos un ítem.';
    for (const it of items) {
      if (it.producto_id === null) return 'Elegí el producto de cada ítem.';
    }
    if (itemCalcs.some((c) => c.incompleto)) {
      return 'Completá bultos / und / costo / IVA en todos los ítems.';
    }
    if (totales.total <= 0) return 'El total corregido debe ser mayor a 0.';
    return null;
  }, [items, itemCalcs, totales]);
  const submitDisabled = submitDisabledReason !== null;

  function updateItem(uid: string, patch: Partial<ItemFormState>) {
    setItems((prev) =>
      prev.map((it) => (it.uid === uid ? { ...it, ...patch } : it)),
    );
  }

  function toggleSuelta(uid: string, nextSuelta: boolean) {
    setItems((prev) =>
      prev.map((it) =>
        it.uid === uid
          ? {
              ...it,
              suelta: nextSuelta,
              costo_por_bulto: '',
              unidades_por_bulto: '',
            }
          : it,
      ),
    );
  }

  function addItem() {
    setItems((prev) => [...prev, makeEmptyItem()]);
  }

  function removeItem(uid: string) {
    setItems((prev) => prev.filter((it) => it.uid !== uid));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    if (submitDisabled || compraId === null) {
      setError(submitDisabledReason ?? 'Revisá el formulario.');
      return;
    }

    const payload: RecibirOCItemInput[] = items
      .filter((it) => it.producto_id !== null)
      .map((it) => {
        const bultos = Number(it.cantidad_bultos);
        const und = it.suelta ? 1 : Number(it.unidades_por_bulto);
        return {
          producto_id: it.producto_id as number,
          cantidad_bultos: Math.trunc(bultos),
          unidades_por_bulto: Math.trunc(und),
          costo_por_bulto: Number(it.costo_por_bulto),
          tasa_iva: Number(it.tasa_iva),
        };
      });

    try {
      await corregir.mutateAsync({
        compra_id: compraId,
        items: payload,
        motivo: motivo.trim() === '' ? null : motivo.trim(),
      });
      onOpenChange(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No pudimos corregir la OC. Probá de nuevo.',
      );
    }
  }

  function handleOpenChange(next: boolean) {
    if (pending) return;
    onOpenChange(next);
  }

  const loadingDetalle = detalleQuery.isLoading;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[90vh] max-w-4xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b border-border px-6 pb-4 pt-6">
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="h-4 w-4 text-primary" aria-hidden="true" />
            Corregir OC recibida {compraId !== null ? `#${compraId}` : ''}
            {proveedorNombre && ` · ${proveedorNombre}`}
          </DialogTitle>
          <DialogDescription>
            Ajustá los ítems de la recepción (producto, cantidades, costos,
            IVA). Se recalculan stock, costos promedio, el gasto y las cuotas
            no pagadas.
          </DialogDescription>
        </DialogHeader>

        {loadingDetalle && (
          <div
            className="flex-1 space-y-2 overflow-y-auto px-6 py-4"
            aria-busy="true"
          >
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                className="h-12 animate-pulse rounded-md border border-border bg-muted/30"
              />
            ))}
          </div>
        )}

        {detalleQuery.error && (
          <div className="flex-1 overflow-y-auto px-6 py-4">
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {detalleQuery.error.message}
            </div>
          </div>
        )}

        {compra && (
          <form
            onSubmit={handleSubmit}
            className="flex flex-1 flex-col overflow-hidden"
            noValidate
          >
            <div className="flex-1 space-y-5 overflow-y-auto px-6 py-4">
              {/* Resumen + advertencias */}
              <div className="space-y-2">
                <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  <p>
                    OC <strong className="text-foreground">#{compra.id}</strong>{' '}
                    ·{' '}
                    <strong className="text-foreground capitalize">
                      {compra.linea}
                    </strong>{' '}
                    · proveedor{' '}
                    <strong className="text-foreground">
                      {proveedorNombre ?? '(eliminado)'}
                    </strong>{' '}
                    · total actual{' '}
                    <strong className="tabular-nums text-foreground">
                      {fmtMoney(Number(compra.monto_total ?? 0))}
                    </strong>
                  </p>
                </div>

                {hayCuotasComprometidas && (
                  <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                    <AlertTriangle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <p>
                      <strong>Ojo:</strong> las cuotas ya pagadas y el
                      anticipo conservan su monto (la plata ya se movió). Solo
                      se redistribuyen las cuotas pendientes con el nuevo
                      total. Si lo pagado + anticipo ya cubre el nuevo total,
                      la corrección no se puede aplicar. Todo queda registrado
                      en el historial de la OC.
                    </p>
                  </div>
                )}
              </div>

              <ItemsSection
                items={items}
                calcs={itemCalcs}
                productosDisponibles={productosDisponibles}
                productosById={productosById}
                productosLoading={productosQuery.isLoading}
                idsYaUsados={idsYaUsados}
                condicionFiscal={condicionFiscal}
                disabled={pending}
                onUpdateItem={updateItem}
                onToggleSuelta={toggleSuelta}
                onAddItem={addItem}
                onRemoveItem={removeItem}
              />

              <div className="space-y-1.5">
                <Label htmlFor="corregir-motivo" className="text-xs">
                  Motivo de la corrección{' '}
                  <span className="text-muted-foreground">(recomendado)</span>
                </Label>
                <textarea
                  id="corregir-motivo"
                  value={motivo}
                  onChange={(e) => setMotivo(e.target.value)}
                  disabled={pending}
                  rows={2}
                  maxLength={500}
                  placeholder="Ej: se cargó el producto equivocado, la factura real dice…"
                  className={cn(
                    'flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                  )}
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
                >
                  {error}
                </div>
              )}
            </div>

            <div className="shrink-0 border-t border-border bg-background px-6 py-4">
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-muted-foreground">
                  <p>
                    NETO{' '}
                    <strong className="tabular-nums text-foreground">
                      {fmtMoney(totales.neto)}
                    </strong>{' '}
                    · IVA{' '}
                    <strong className="tabular-nums text-foreground">
                      {fmtMoney(totales.iva)}
                    </strong>{' '}
                    · TOTAL{' '}
                    <strong className="tabular-nums text-foreground">
                      {fmtMoney(totales.total)}
                    </strong>
                  </p>
                  <p className="mt-0.5">
                    Gasto (EERR){' '}
                    <strong className="tabular-nums text-foreground">
                      {fmtMoney(montoGasto)}
                    </strong>
                    {condicionFiscal === 'responsable_inscripto'
                      ? ' · RI: neto'
                      : ' · Monotributo: total c/IVA'}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => handleOpenChange(false)}
                    disabled={pending}
                  >
                    Cancelar
                  </Button>
                  <Button
                    type="submit"
                    disabled={pending || submitDisabled}
                    title={submitDisabledReason ?? undefined}
                  >
                    {pending ? 'Corrigiendo…' : 'Aplicar corrección'}
                  </Button>
                </div>
              </div>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
