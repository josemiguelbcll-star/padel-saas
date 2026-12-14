import { Banknote, Minus, Plus, ShoppingCart, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ProductoConStock } from '@/types/database';
import type { BuffetMesaCobro } from './hooks/useMesasBuffet';
import {
  cobroDestinoLabel,
  cobroUsuarioNombre,
  medioPagoLabel,
} from './hooks/useMesasBuffet';
import { productoVarianteLabel } from './productoVariante';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export interface VentaItemEnriquecido {
  producto: ProductoConStock;
  cantidad: number;
  subtotal: number;
}

interface VentaActualProps {
  items: VentaItemEnriquecido[];
  total: number;
  onIncrement: (productoId: number) => void;
  onDecrement: (productoId: number) => void;
  onCerrar: () => void;
  /** Si se provee, cuando el carrito está vacío se muestra un botón para
   *  cerrar la mesa sin registrar venta (solo aplica a mesas). */
  onCerrarVacia?: () => void;
  readOnly?: boolean;
  /**
   * true = mesa: cada incremento descuenta stock server-side, así que el
   * tope es `stock_actual <= 0` (no `cantidad >= stock_actual`, que
   * doble-contaría lo ya cargado en la mesa).
   */
  descuentaAlAgregar?: boolean;
  /**
   * Modo mesa con abonos (0188): si se provee `onCobrar`, se muestra el
   * resumen abonado/pendiente, el botón Cobrar y la lista de abonos.
   */
  cobros?: BuffetMesaCobro[];
  abonado?: number;
  pendiente?: number;
  onCobrar?: () => void;
  onAnularCobro?: (cobroId: number) => void;
  anulandoCobro?: boolean;
}

/**
 * Panel "Venta actual" (derecha de la pantalla). Lista los items del
 * carrito con [-] cantidad [+] para ajustar, subtotales y total vivo.
 *
 * El carrito vive en BuffetPage como `Map<producto_id, cantidad>`; este
 * componente sólo recibe la lista enriquecida con el producto+subtotal
 * ya resueltos.
 *
 * Sticky en desktop (top-4) para que quede visible al scrollear el
 * catálogo largo.
 */
export function VentaActual({
  items,
  total,
  onIncrement,
  onDecrement,
  onCerrar,
  onCerrarVacia,
  readOnly,
  descuentaAlAgregar = false,
  cobros,
  abonado,
  pendiente,
  onCobrar,
  onAnularCobro,
  anulandoCobro,
}: VentaActualProps) {
  const vacio = items.length === 0;

  return (
    <aside
      aria-label="Venta actual"
      className="space-y-3 rounded-md border border-border bg-card p-4 lg:sticky lg:top-4"
    >
      <div className="flex items-center gap-2">
        <ShoppingCart className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-sm font-semibold text-foreground">Venta actual</h2>
      </div>

      {vacio ? (
        <>
          <p className="py-6 text-center text-xs text-muted-foreground">
            Vacía. Tocá un producto del catálogo para sumarlo.
          </p>
          {onCerrarVacia && !readOnly && (
            <Button
              type="button"
              variant="outline"
              onClick={onCerrarVacia}
              className="w-full"
              size="sm"
            >
              Cerrar mesa sin cobro
            </Button>
          )}
        </>
      ) : (
        <>
          <ul className="space-y-2">
            {items.map((item) => (
              <li
                key={item.producto.id}
                className="flex items-start gap-2 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {item.producto.nombre}
                  </div>
                  {productoVarianteLabel(item.producto) && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {productoVarianteLabel(item.producto)}
                    </div>
                  )}
                  <div className="text-[11px] text-muted-foreground tabular-nums">
                    {currencyFmt.format(item.producto.precio)} c/u
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => onDecrement(item.producto.id)}
                    disabled={readOnly}
                    aria-label={`Quitar uno de ${item.producto.nombre}`}
                    className="h-7 w-7"
                  >
                    <Minus className="h-3 w-3" />
                  </Button>
                  <span className="w-6 text-center text-sm tabular-nums">
                    {item.cantidad}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={() => onIncrement(item.producto.id)}
                    disabled={
                      readOnly ||
                      (descuentaAlAgregar
                        ? item.producto.stock_actual <= 0
                        : item.cantidad >= item.producto.stock_actual)
                    }
                    aria-label={`Sumar uno de ${item.producto.nombre}`}
                    className="h-7 w-7"
                  >
                    <Plus className="h-3 w-3" />
                  </Button>
                </div>

                <div className="w-20 shrink-0 text-right text-sm font-medium tabular-nums text-foreground">
                  {currencyFmt.format(item.subtotal)}
                </div>
              </li>
            ))}
          </ul>

          <div className="flex items-baseline justify-between border-t border-border pt-3">
            <span className="text-sm text-muted-foreground">Total</span>
            <span className="text-lg font-semibold tabular-nums text-foreground">
              {currencyFmt.format(total)}
            </span>
          </div>

          {/* Abonos de la mesa (0188): lo ya cobrado impacta caja en el
              momento; el cierre solo cobra el saldo restante. */}
          {onCobrar && abonado !== undefined && pendiente !== undefined && (
            <div className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  Abonado{' '}
                  <strong className="text-emerald-600 dark:text-emerald-400 tabular-nums">
                    {currencyFmt.format(abonado)}
                  </strong>
                </span>
                <span className="text-muted-foreground">
                  Pendiente{' '}
                  <strong
                    className={`tabular-nums ${
                      pendiente > 0.01
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {currencyFmt.format(pendiente)}
                  </strong>
                </span>
              </div>

              {!readOnly && pendiente > 0.01 && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={onCobrar}
                  className="w-full"
                  size="sm"
                >
                  <Banknote className="h-3.5 w-3.5" />
                  Cobrar / Abonar
                </Button>
              )}

              {(cobros ?? []).length > 0 && (
                <ul className="space-y-1 border-t border-border/60 pt-2">
                  {[...(cobros ?? [])]
                    .sort((a, b) => b.fecha_hora.localeCompare(a.fecha_hora))
                    .map((c) => (
                      <li
                        key={c.id}
                        className="flex items-start gap-2 text-[11px]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="shrink-0 tabular-nums text-muted-foreground">
                              {new Date(c.fecha_hora).toLocaleString('es-AR', {
                                day: '2-digit',
                                month: '2-digit',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </span>
                            <span className="truncate font-medium text-foreground">
                              {medioPagoLabel(c.medio_pago)}
                            </span>
                            <span className="shrink-0 font-semibold tabular-nums text-foreground">
                              {currencyFmt.format(Number(c.monto))}
                            </span>
                          </div>
                          <div className="truncate text-muted-foreground">
                            → {cobroDestinoLabel(c)}
                            {cobroUsuarioNombre(c) ? ` · por ${cobroUsuarioNombre(c)}` : ''}
                            {c.observaciones ? ` · ${c.observaciones}` : ''}
                          </div>
                        </div>
                        {!readOnly && onAnularCobro && (
                          <button
                            type="button"
                            onClick={() => onAnularCobro(c.id)}
                            disabled={anulandoCobro}
                            aria-label="Anular cobro"
                            title="Anular cobro (solo si su caja sigue abierta)"
                            className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </li>
                    ))}
                </ul>
              )}
            </div>
          )}

          <Button
            type="button"
            onClick={onCerrar}
            disabled={readOnly}
            className="w-full"
            size="lg"
          >
            {readOnly
              ? 'Solo lectura'
              : onCobrar && pendiente !== undefined && pendiente <= 0.01
                ? 'Cerrar mesa (ya paga)'
                : 'Cerrar venta'}
          </Button>
        </>
      )}
    </aside>
  );
}
