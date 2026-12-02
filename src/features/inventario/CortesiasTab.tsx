import { useMemo, useState } from 'react';
import { Gift, Plus, Search, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { useUsuariosClub } from '@/features/configuracion/hooks/useUsuariosClub';
import type { ProductoConStock } from '@/types/database';
import { useInventarioProductos } from './hooks/useInventarioProductos';
import {
  useCortesias,
  useRegistrarCortesia,
  type CortesiaItemInput,
} from './hooks/useCortesias';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const fechaHoraFmt = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

interface ItemCarrito extends CortesiaItemInput {
  producto: ProductoConStock;
}

/**
 * Tab Cortesías: entrega de productos sin cargo. Elegís productos y
 * cantidades, el sistema muestra el costo total (suma de costos unitarios
 * × cantidad), quién la entrega y una observación opcional. Al confirmar
 * descuenta stock (fuente='cortesia') y queda en el historial.
 */
export function CortesiasTab() {
  const { user } = useSession();
  const canEdit =
    getPermiso(user, 'inventario', 'editar') ||
    getPermiso(user, 'configuracion', 'editar');

  const { data: productos, isLoading: cargandoProductos } =
    useInventarioProductos();
  const { data: cortesias, isLoading: cargandoCortesias } = useCortesias();
  const { data: usuarios } = useUsuariosClub();
  const registrar = useRegistrarCortesia();

  const [busqueda, setBusqueda] = useState('');
  const [carrito, setCarrito] = useState<ItemCarrito[]>([]);
  const [entregadoPor, setEntregadoPor] = useState('');
  const [observaciones, setObservaciones] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [exito, setExito] = useState<string | null>(null);

  // Productos activos, ordenados por nombre, para el buscador.
  const productosActivos = useMemo(
    () =>
      (productos ?? [])
        .filter((p) => p.activo)
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    [productos],
  );

  // Resultados del buscador (máx 8) — insensible a mayúsculas y acentos.
  const resultados = useMemo(() => {
    const q = normalizar(busqueda);
    if (!q) return [];
    return productosActivos
      .filter((p) => normalizar(p.nombre).includes(q))
      .slice(0, 8);
  }, [busqueda, productosActivos]);

  const nombresUsuarios = useMemo(
    () =>
      (usuarios ?? [])
        .filter((u) => u.activo)
        .map((u) => u.nombre)
        .sort((a, b) => a.localeCompare(b, 'es')),
    [usuarios],
  );

  const totales = useMemo(() => {
    let costoTotal = 0;
    let unidades = 0;
    let hayCostoFaltante = false;
    for (const item of carrito) {
      unidades += item.cantidad;
      if (item.producto.costo == null) {
        hayCostoFaltante = true;
      } else {
        costoTotal += item.producto.costo * item.cantidad;
      }
    }
    return { costoTotal, unidades, hayCostoFaltante };
  }, [carrito]);

  function agregarProducto(p: ProductoConStock) {
    setError(null);
    setExito(null);
    setBusqueda('');
    setCarrito((prev) => {
      const existente = prev.find((i) => i.producto_id === p.id);
      if (existente) {
        return prev.map((i) =>
          i.producto_id === p.id
            ? { ...i, cantidad: Math.min(i.cantidad + 1, Math.max(p.stock_actual, 1)) }
            : i,
        );
      }
      return [...prev, { producto_id: p.id, cantidad: 1, producto: p }];
    });
  }

  function cambiarCantidad(productoId: number, cantidad: number) {
    setCarrito((prev) =>
      prev.map((i) => {
        if (i.producto_id !== productoId) return i;
        const max = Math.max(i.producto.stock_actual, 1);
        const nueva = Math.max(0, Math.min(Math.floor(cantidad) || 0, max));
        return { ...i, cantidad: nueva };
      }),
    );
  }

  function quitarItem(productoId: number) {
    setCarrito((prev) => prev.filter((i) => i.producto_id !== productoId));
  }

  function resetForm() {
    setCarrito([]);
    setBusqueda('');
    setEntregadoPor('');
    setObservaciones('');
    setError(null);
  }

  async function confirmar() {
    setError(null);
    setExito(null);
    const items = carrito.filter((i) => i.cantidad > 0);
    if (items.length === 0) {
      setError('Agregá al menos un producto con cantidad mayor a 0.');
      return;
    }
    const quien = entregadoPor.trim();
    if (!quien) {
      setError('Indicá quién entrega la cortesía.');
      return;
    }
    try {
      const creada = await registrar.mutateAsync({
        items: items.map((i) => ({
          producto_id: i.producto_id,
          cantidad: i.cantidad,
        })),
        entregado_por: quien,
        observaciones: observaciones.trim() || null,
      });
      setExito(
        `Cortesía registrada: ${items.reduce((s, i) => s + i.cantidad, 0)} u. · ${currencyFmt.format(creada.costo_total)}`,
      );
      resetForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No pudimos registrar la cortesía.');
    }
  }

  return (
    <div className="space-y-6">
      {canEdit && (
        <section className="rounded-lg border border-border bg-card p-4 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Nueva cortesía</h2>
            <p className="text-xs text-muted-foreground">
              Entregá productos sin cargo. Se descuenta el stock y queda registrado
              quién la entregó y cuánto costó.
            </p>
          </div>

          {/* Buscador de productos */}
          <div className="relative max-w-md">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder={
                cargandoProductos ? 'Cargando productos…' : 'Buscar producto…'
              }
              className="pl-8"
              disabled={cargandoProductos}
            />
            {resultados.length > 0 && (
              <ul className="absolute z-10 mt-1 w-full overflow-hidden rounded-md border border-border bg-popover shadow-md">
                {resultados.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => agregarProducto(p)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-muted/60"
                    >
                      <span className="truncate">{p.nombre}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        stock {p.stock_actual}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Carrito */}
          {carrito.length > 0 && (
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Producto</th>
                    <th className="px-3 py-2 text-right font-medium">Stock</th>
                    <th className="px-3 py-2 text-right font-medium">Cantidad</th>
                    <th className="px-3 py-2 text-right font-medium">Costo unit.</th>
                    <th className="px-3 py-2 text-right font-medium">Subtotal</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {carrito.map((item) => (
                    <tr key={item.producto_id} className="border-t border-border">
                      <td className="px-3 py-2">{item.producto.nombre}</td>
                      <td className="px-3 py-2 text-right text-muted-foreground">
                        {item.producto.stock_actual}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Input
                          type="number"
                          min={0}
                          max={Math.max(item.producto.stock_actual, 1)}
                          value={item.cantidad || ''}
                          onChange={(e) =>
                            cambiarCantidad(item.producto_id, Number(e.target.value))
                          }
                          className="ml-auto h-8 w-20 text-right"
                        />
                      </td>
                      <td className="px-3 py-2 text-right text-muted-foreground">
                        {item.producto.costo != null
                          ? currencyFmt.format(item.producto.costo)
                          : '—'}
                      </td>
                      <td className="px-3 py-2 text-right font-medium">
                        {item.producto.costo != null
                          ? currencyFmt.format(item.producto.costo * item.cantidad)
                          : '—'}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => quitarItem(item.producto_id)}
                          aria-label={`Quitar ${item.producto.nombre}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Campos */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cortesia-por">¿Quién entrega la cortesía?</Label>
              <Input
                id="cortesia-por"
                value={entregadoPor}
                onChange={(e) => setEntregadoPor(e.target.value)}
                placeholder="Nombre del jugador, profesor o staff"
                list="cortesia-usuarios"
              />
              <datalist id="cortesia-usuarios">
                {nombresUsuarios.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cortesia-obs">Observación (opcional)</Label>
              <Input
                id="cortesia-obs"
                value={observaciones}
                onChange={(e) => setObservaciones(e.target.value)}
                placeholder="Motivo, cliente, evento…"
              />
            </div>
          </div>

          {/* Total + acciones */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
            <div className="text-sm">
              <span className="text-muted-foreground">
                {totales.unidades} u. · Costo total estimado:{' '}
              </span>
              <span
                className={cn(
                  'font-semibold',
                  totales.hayCostoFaltante && 'text-amber-600',
                )}
              >
                {currencyFmt.format(totales.costoTotal)}
              </span>
              {totales.hayCostoFaltante && (
                <span className="ml-1 text-xs text-amber-600">
                  (parcial — hay productos sin costo cargado)
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {carrito.length > 0 && (
                <Button type="button" variant="ghost" onClick={resetForm}>
                  Limpiar
                </Button>
              )}
              <Button
                type="button"
                onClick={confirmar}
                disabled={registrar.isPending || carrito.length === 0}
                className="gap-1.5"
              >
                <Plus className="h-4 w-4" />
                {registrar.isPending ? 'Registrando…' : 'Registrar cortesía'}
              </Button>
            </div>
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {exito && <p className="text-sm text-emerald-600">{exito}</p>}
        </section>
      )}

      {/* Historial */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-foreground">Historial de cortesías</h2>
        {cargandoCortesias ? (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        ) : !cortesias || cortesias.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-10 text-center">
            <Gift className="h-6 w-6 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              Todavía no se registraron cortesías.
            </p>
          </div>
        ) : (
          <ul className="space-y-2">
            {cortesias.map((c) => (
              <li
                key={c.id}
                className="rounded-lg border border-border bg-card p-3 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium">{c.entregado_por}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {fechaHoraFmt.format(new Date(c.fecha))}
                      {c.usuario_nombre ? ` · registró ${c.usuario_nombre}` : ''}
                    </span>
                  </div>
                  <span className="font-semibold">
                    {currencyFmt.format(c.costo_total)}
                  </span>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  {c.items
                    .map((i) => `${i.cantidad}× ${i.producto_nombre}`)
                    .join(' · ')}
                </p>
                {c.observaciones && (
                  <p className="mt-1 text-xs italic text-muted-foreground">
                    {c.observaciones}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function normalizar(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}
