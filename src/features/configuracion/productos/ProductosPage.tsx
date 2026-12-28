import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  FileSpreadsheet,
  PackagePlus,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { DataPagination } from '@/components/data-table/DataPagination';
import { useClientPagination } from '@/components/data-table/useClientPagination';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { useDeleteProducto } from '@/features/configuracion/hooks/useProductos';
import { useProductosConStock } from '@/features/configuracion/hooks/useProductosConStock';
import type { Linea, Producto, ProductoConStock } from '@/types/database';
import { ImportarStockDialog } from '@/features/buffet/ImportarStockDialog';
import { productoVarianteLabel } from '@/features/buffet/productoVariante';
import { CargarStockDialog } from './CargarStockDialog';
import { ProductoFormDialog } from './ProductoFormDialog';
import { CATEGORIA_LABEL, LINEA_LABEL } from './productoSchema';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function ProductosPage() {
  const { user } = useSession();
  const canEdit =
    getPermiso(user, 'configuracion', 'editar') ||
    getPermiso(user, 'inventario', 'editar');

  const productosQuery = useProductosConStock();
  const deleteMutation = useDeleteProducto();

  const [tabActivo, setTabActivo] = useState<Linea | 'todas'>('todas');
  const [formOpen, setFormOpen] = useState(false);
  const [importarOpen, setImportarOpen] = useState(false);
  const [editing, setEditing] = useState<Producto | null>(null);
  const [cargarOpen, setCargarOpen] = useState(false);
  const [cargarTarget, setCargarTarget] = useState<ProductoConStock | null>(
    null,
  );
  const [toDelete, setToDelete] = useState<ProductoConStock | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busqueda, setBusqueda] = useState('');

  // Conteos por línea para los badges de los tabs. Se calculan sobre
  // TODOS los productos (no solo los del tab activo) para que los
  // contadores estén siempre al día.
  const productosTodos = useMemo(
    () => productosQuery.data ?? [],
    [productosQuery.data],
  );
  const conteoPorLinea = useMemo(
    () => ({
      todas: productosTodos.length,
      buffet: productosTodos.filter((p) => p.linea === 'buffet').length,
      shop: productosTodos.filter((p) => p.linea === 'shop').length,
    }),
    [productosTodos],
  );

  function openNew(): void {
    setEditing(null);
    setFormOpen(true);
  }

  function openEdit(p: ProductoConStock): void {
    // El form sólo necesita Producto puro (sin stock_actual). Extraemos.
    const { stock_actual: _ignore, ...puro } = p;
    setEditing(puro);
    setFormOpen(true);
  }

  function openCargar(p: ProductoConStock): void {
    setCargarTarget(p);
    setCargarOpen(true);
  }

  function requestDelete(p: ProductoConStock): void {
    setDeleteError(null);
    setToDelete(p);
  }

  async function confirmDelete(): Promise<void> {
    if (!toDelete) return;
    setDeleteError(null);
    try {
      await deleteMutation.mutateAsync(toDelete.id);
      setToDelete(null);
    } catch (err) {
      // Si tiene movimientos, el trigger devuelve un mensaje accionable
      // ("Desactivalo en su lugar..."). Lo mostramos tal cual.
      setDeleteError(
        err instanceof Error
          ? err.message
          : 'No pudimos eliminar el producto. Probá de nuevo.',
      );
    }
  }

  return (
    <section className="space-y-4">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            Productos
          </h2>
          <p className="text-sm text-muted-foreground">
            Catálogo separado por línea (Buffet y Shop). El stock se
            carga via "Cargar stock" por producto; cada carga queda
            registrada como movimiento de inventario.
          </p>
        </div>
        {canEdit && (
          <div className="flex items-center gap-2 shrink-0">
            <Button type="button" variant="outline" onClick={() => setImportarOpen(true)}>
              <FileSpreadsheet className="h-4 w-4" />
              Importar Excel
            </Button>
            <Button type="button" onClick={openNew}>
              <Plus className="h-4 w-4" />
              Agregar producto
            </Button>
          </div>
        )}
      </header>

      {/* Tabs Buffet / Shop */}
      <div
        role="tablist"
        aria-label="Línea de producto"
        className="flex gap-1 border-b border-border"
      >
        {(['todas', 'buffet', 'shop'] as const).map((linea) => (
          <button
            key={linea}
            type="button"
            role="tab"
            aria-selected={tabActivo === linea}
            onClick={() => setTabActivo(linea)}
            className={cn(
              '-mb-px border-b-2 px-4 py-2 text-sm font-medium transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              tabActivo === linea
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {linea === 'todas' ? 'Todos' : LINEA_LABEL[linea]}
            <span className="ml-1.5 text-xs text-muted-foreground">
              ({conteoPorLinea[linea]})
            </span>
          </button>
        ))}
      </div>

      <div className="relative max-w-sm">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          type="search"
          value={busqueda}
          onChange={(e) => setBusqueda(e.target.value)}
          placeholder="Buscar por nombre, categoría, código, talla, color, precio o estado…"
          className="pl-9 h-9 text-xs"
          aria-label="Buscar producto"
        />
      </div>

      <ProductosTable
        query={productosQuery}
        lineaFiltro={tabActivo}
        busqueda={busqueda}
        canEdit={canEdit}
        onEdit={openEdit}
        onCargarStock={openCargar}
        onDelete={requestDelete}
      />

      <ProductoFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        initialValue={editing}
        initialLinea={tabActivo === 'todas' ? 'buffet' : tabActivo}
      />

      <CargarStockDialog
        open={cargarOpen}
        onOpenChange={(open) => {
          setCargarOpen(open);
          if (!open) setCargarTarget(null);
        }}
        producto={cargarTarget}
      />

      <Dialog
        open={!!toDelete}
        onOpenChange={(open) => {
          if (!open) {
            setToDelete(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>¿Eliminar producto?</DialogTitle>
            <DialogDescription>
              Esta acción no se puede deshacer. El producto
              {toDelete ? ` "${toDelete.nombre}"` : ''} se va a eliminar de
              forma permanente. Si tiene movimientos de stock (compras o
              ventas), no se puede borrar — usá "Desactivar" desde el
              formulario de edición en su lugar.
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {deleteError}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setToDelete(null)}
              disabled={deleteMutation.isPending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                void confirmDelete();
              }}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? 'Eliminando…' : 'Eliminar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImportarStockDialog
        open={importarOpen}
        onOpenChange={setImportarOpen}
        onSuccess={() => {}}
      />
    </section>
  );
}

interface ProductosTableProps {
  query: ReturnType<typeof useProductosConStock>;
  lineaFiltro: Linea | 'todas';
  busqueda: string;
  canEdit: boolean;
  onEdit: (p: ProductoConStock) => void;
  onCargarStock: (p: ProductoConStock) => void;
  onDelete: (p: ProductoConStock) => void;
}

function ProductosTable({
  query,
  lineaFiltro,
  busqueda,
  canEdit,
  onEdit,
  onCargarStock,
  onDelete,
}: ProductosTableProps) {
  const productos = (query.data ?? []).filter(
    (p) =>
      (lineaFiltro === 'todas' || p.linea === lineaFiltro) &&
      productoCoincide(p, busqueda),
  );
  const paginacion = useClientPagination(productos, 25);

  if (query.isLoading) {
    return (
      <div className="space-y-2" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-12 animate-pulse rounded-md border border-border bg-muted/40"
          />
        ))}
      </div>
    );
  }

  if (query.error) {
    return (
      <div
        role="alert"
        className="rounded-md border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
      >
        {query.error.message}
      </div>
    );
  }

  const lineaLabel =
    lineaFiltro === 'todas'
      ? 'el catálogo'
      : `la línea ${lineaFiltro === 'buffet' ? 'buffet' : 'shop'}`;

  if (productos.length === 0) {
    const hayEnLinea =
      lineaFiltro === 'todas' ||
      (query.data ?? []).some((p) => p.linea === lineaFiltro);
    return (
      <div className="rounded-md border border-dashed border-border p-8 text-center">
        <p className="text-sm text-muted-foreground">
          {busqueda.trim() && hayEnLinea
            ? `Ningún producto en ${lineaLabel} coincide con "${busqueda.trim()}". Probá con otro término.`
            : canEdit
              ? `Todavía no agregaste productos en ${lineaLabel}. Cargá el primero para empezar a venderlo en el mostrador.`
              : `El administrador todavía no agregó productos en ${lineaLabel}.`}
        </p>
      </div>
    );
  }

  return (
    <>
      {/* Tabla (Desktop) */}
      <div className="hidden md:block overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/30 text-left text-xs uppercase tracking-wider text-muted-foreground">
              <th className="px-3 py-2 font-medium">Nombre</th>
              <th className="px-3 py-2 font-medium">Categoría</th>
              <th className="px-3 py-2 text-right font-medium">Precio</th>
              <th className="px-3 py-2 text-right font-medium">Costo</th>
              <th className="px-3 py-2 text-right font-medium">Margen</th>
              <th className="px-3 py-2 text-right font-medium">Stock</th>
              <th className="px-3 py-2 text-right font-medium">Mínimo</th>
              <th className="px-3 py-2 font-medium">Estado</th>
              {canEdit && (
                <th className="w-1 px-3 py-2 text-right font-medium">
                  <span className="sr-only">Acciones</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {paginacion.pageItems.map((p) => (
              <tr
                key={p.id}
                className={cn(
                  'border-b border-border last:border-b-0 transition-colors',
                  !p.activo && 'bg-muted/20',
                )}
              >
                <td
                  className={cn(
                    'px-3 py-3 font-medium',
                    p.activo ? 'text-foreground' : 'text-muted-foreground',
                  )}
                >
                  {p.nombre}
                  {(productoVarianteLabel(p) || p.codigo) && (
                    <span className="block text-[11px] font-normal text-muted-foreground">
                      {[productoVarianteLabel(p), p.codigo]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </td>
                <td className="px-3 py-3 text-muted-foreground">
                  {CATEGORIA_LABEL[p.categoria]}
                </td>
                <td className="px-3 py-3 text-right tabular-nums text-foreground">
                  {currencyFmt.format(p.precio)}
                </td>
                <td className="px-3 py-3 text-right">
                  <CostoCell producto={p} />
                </td>
                <td className="px-3 py-3 text-right">
                  <MargenCell producto={p} />
                </td>
                <td className="px-3 py-3 text-right">
                  <StockCell producto={p} />
                </td>
                <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                  {p.stock_minimo}
                </td>
                <td className="px-3 py-3">
                  {p.activo ? (
                    <span className="text-foreground">Activo</span>
                  ) : (
                    <span className="text-muted-foreground">Inactivo</span>
                  )}
                </td>
                {canEdit && (
                  <td className="px-3 py-3">
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onCargarStock(p)}
                        aria-label={`Cargar stock de ${p.nombre}`}
                        title="Cargar stock"
                      >
                        <PackagePlus className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onEdit(p)}
                        aria-label={`Editar ${p.nombre}`}
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => onDelete(p)}
                        aria-label={`Eliminar ${p.nombre}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        <DataPagination
          pagination={paginacion}
          className="border-t border-border/60"
        />
      </div>

      {/* Tarjetas (Mobile) */}
      <div className="md:hidden space-y-3">
        {paginacion.pageItems.map((p) => {
          return (
            <div
              key={p.id}
              className={cn(
                'rounded-xl border border-border bg-card p-4 shadow-sm space-y-3 transition-colors',
                !p.activo && 'bg-muted/20',
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3
                    className={cn(
                      'font-semibold text-base',
                      p.activo ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    {p.nombre}
                  </h3>
                  {(productoVarianteLabel(p) || p.codigo) && (
                    <span className="text-xs text-muted-foreground mt-0.5 block">
                      {[productoVarianteLabel(p), p.codigo]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                  <span className="text-xs text-muted-foreground mt-0.5 block">
                    {CATEGORIA_LABEL[p.categoria]}
                  </span>
                  <span
                    className={cn(
                      'inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium mt-1',
                      p.activo
                        ? 'bg-green-50 text-green-700 border border-green-200 dark:bg-green-950/30 dark:text-green-400 dark:border-green-800'
                        : 'bg-muted text-muted-foreground border border-border',
                    )}
                  >
                    {p.activo ? 'Activo' : 'Inactivo'}
                  </span>
                </div>

                <div className="text-right">
                  <span className="text-[10px] uppercase font-semibold tracking-wide text-muted-foreground block">
                    Precio
                  </span>
                  <span className="font-bold text-foreground tabular-nums text-base">
                    {currencyFmt.format(p.precio)}
                  </span>
                </div>
              </div>

              {/* Detalles en Grid de 3 col */}
              <div className="grid grid-cols-3 gap-x-2 gap-y-1.5 text-xs border-t border-border/60 pt-3 text-muted-foreground">
                <div>
                  <span className="block text-[10px] uppercase font-medium tracking-wide text-muted-foreground/60">
                    Costo
                  </span>
                  <CostoCell producto={p} />
                </div>
                <div>
                  <span className="block text-[10px] uppercase font-medium tracking-wide text-muted-foreground/60">
                    Margen
                  </span>
                  <MargenCell producto={p} />
                </div>
                <div className="text-right">
                  <span className="block text-[10px] uppercase font-medium tracking-wide text-muted-foreground/60 text-right">
                    Stock (Mín)
                  </span>
                  <span className="text-foreground inline-flex items-center justify-end gap-1">
                    <StockCell producto={p} />
                    <span className="text-[10px] text-muted-foreground">
                      ({p.stock_minimo})
                    </span>
                  </span>
                </div>
              </div>

              {/* Acciones */}
              {canEdit && (
                <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onCargarStock(p)}
                    className="h-8 gap-1.5"
                  >
                    <PackagePlus className="h-4 w-4" />
                    Stock
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onEdit(p)}
                    className="h-8 gap-1.5"
                  >
                    <Pencil className="h-4 w-4" />
                    Editar
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onDelete(p)}
                    className="h-8 text-destructive border-destructive/20 hover:bg-destructive/5 gap-1.5"
                  >
                    <Trash2 className="h-4 w-4" />
                    Eliminar
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="md:hidden rounded-md border border-border bg-card px-3">
        <DataPagination pagination={paginacion} />
      </div>
    </>
  );
}

function CostoCell({ producto }: { producto: ProductoConStock }) {
  // NULL = no cargado → "—" muted. Es importante distinguir esto de
  // "cuesta cero real": un 0 hardcodeado sería una mentira contable.
  if (producto.costo === null) {
    return <span className="tabular-nums text-muted-foreground">—</span>;
  }
  return (
    <span className="tabular-nums text-foreground">
      {currencyFmt.format(producto.costo)}
    </span>
  );
}

function MargenCell({ producto }: { producto: ProductoConStock }) {
  // Sin costo cargado → margen no calculable. No mostramos un margen falso.
  if (producto.costo === null) {
    return <span className="tabular-nums text-muted-foreground">—</span>;
  }
  const margen = producto.precio - producto.costo;
  // Margen negativo: rojo. El club puede tener motivos para vender por
  // debajo del costo (promoción, liquidación), no bloqueamos; solo
  // marcamos visualmente para que sea obvio en la tabla.
  return (
    <span
      className={cn(
        'tabular-nums',
        margen < 0 ? 'text-destructive' : 'text-foreground',
      )}
    >
      {currencyFmt.format(margen)}
    </span>
  );
}

function StockCell({ producto }: { producto: ProductoConStock }) {
  // Sin stock: gris, sin ícono. Cero stock no es un "warning", es un
  // hecho operativo (el producto no se puede vender hasta que se cargue).
  if (producto.stock_actual <= 0) {
    return (
      <span className="tabular-nums text-muted-foreground">
        {producto.stock_actual}
      </span>
    );
  }

  // Stock bajo: ámbar + ícono. Sólo cuando hay un mínimo configurado y
  // el stock actual está por debajo.
  if (producto.stock_minimo > 0 && producto.stock_actual < producto.stock_minimo) {
    return (
      <span className="inline-flex items-center justify-end gap-1 tabular-nums text-amber-600 dark:text-amber-500">
        <AlertTriangle className="h-3.5 w-3.5" aria-label="Stock bajo" />
        {producto.stock_actual}
      </span>
    );
  }

  return (
    <span className="tabular-nums text-foreground">
      {producto.stock_actual}
    </span>
  );
}

function normalizar(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/**
 * Búsqueda multi-campo sobre el catálogo: nombre, categoría (label),
 * código/SKU, talla, color, precio, costo, stock, mínimo y estado.
 * Sin acentos ni mayúsculas; la coma decimal también matchea el punto.
 */
function productoCoincide(p: ProductoConStock, busqueda: string): boolean {
  const q = normalizar(busqueda.trim());
  if (!q) return true;
  const variantes = [q, q.replace(',', '.')];
  const campos = [
    p.nombre,
    CATEGORIA_LABEL[p.categoria],
    p.codigo,
    p.talla,
    p.color,
    p.activo ? 'activo' : 'inactivo',
    String(p.precio),
    p.costo === null ? '' : String(p.costo),
    String(p.stock_actual),
    String(p.stock_minimo),
  ];
  return campos.some((c) =>
    variantes.some((v) => normalizar(c).includes(v)),
  );
}
