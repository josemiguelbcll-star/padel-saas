import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronLeft, FileSpreadsheet, History, Plus, Tag, UtensilsCrossed, X } from 'lucide-react';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { useProductosConStock } from '@/features/configuracion/hooks/useProductosConStock';
import { Catalogo } from './Catalogo';
import { CerrarVentaDialog } from './CerrarVentaDialog';
import { VentaActual, type VentaItemEnriquecido } from './VentaActual';
import {
  mesaCobrado,
  mesaPendiente,
  useAnularCobroMesa,
  useMesas,
  useCrearMesa,
  useCargarConsumoMesa,
  useQuitarConsumoMesa,
  useCerrarMesaVacia,
  type BuffetMesa,
} from './hooks/useMesasBuffet';
import { CobrarMesaDialog } from './CobrarMesaDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ImportarStockDialog } from './ImportarStockDialog';
import { PromosPanel } from './PromosPanel';
import { HistorialVentas } from './HistorialVentas';
import { usePromosBuffet } from './hooks/usePromosBuffet';
import type { PromoBuffet } from '@/types/database';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

function loadCartFromStorage(key: string): Map<number, number> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Map();
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return new Map();
    const map = new Map<number, number>();
    for (const entry of arr) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === 'number' &&
        typeof entry[1] === 'number' &&
        entry[1] > 0
      ) {
        map.set(entry[0], Math.floor(entry[1]));
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function BuffetPage() {
  const { user, club } = useSession();
  const canEdit = getPermiso(user, 'mostrador', 'editar');
  const puedeVerVentas = getPermiso(user, 'ventas', 'ver');

  const productosQuery = useProductosConStock();
  const productos = useMemo(
    () => productosQuery.data ?? [],
    [productosQuery.data],
  );
  const promosQuery = usePromosBuffet();

  const [activeTab, setActiveTab] = useState<'mostrador' | 'mesas' | 'promos' | 'ventas'>('mostrador');

  // Mostrador Cart: Map<producto_id, cantidad>.
  // Persiste en localStorage por club: si el operador sale a reponer
  // stock u otra pantalla, el carrito lo espera al volver (se limpia
  // solo al registrar la venta o dejarlo vacío).
  const cartKey = `matchgo-venta-directa-cart-${club?.id ?? 'none'}`;
  const [cart, setCart] = useState<Map<number, number>>(() =>
    loadCartFromStorage(cartKey),
  );

  // Si cambia el club activo, recargar el carrito de ese club.
  const cartKeyRef = useRef(cartKey);
  useEffect(() => {
    if (cartKeyRef.current === cartKey) return;
    cartKeyRef.current = cartKey;
    setCart(loadCartFromStorage(cartKey));
  }, [cartKey]);

  // Guardar carrito en cada cambio.
  useEffect(() => {
    try {
      if (cart.size === 0) {
        window.localStorage.removeItem(cartKey);
      } else {
        window.localStorage.setItem(cartKey, JSON.stringify([...cart]));
      }
    } catch {
      /* localStorage no disponible: el carrito vive solo en memoria */
    }
  }, [cart, cartKey]);

  // Selected mesa for detailing
  const [selectedMesaId, setSelectedMesaId] = useState<number | null>(null);

  // Dialogs
  const [cerrarOpen, setCerrarOpen] = useState(false);
  const [cerrarMesaOpen, setCerrarMesaOpen] = useState(false);
  const [cobrarMesaOpen, setCobrarMesaOpen] = useState(false);
  const [nuevaMesaOpen, setNuevaMesaOpen] = useState(false);
  const [importarStockOpen, setImportarStockOpen] = useState(false);
  const [nuevaMesaName, setNuevaMesaName] = useState('');
  const [promoMesaError, setPromoMesaError] = useState<string | null>(null);
  const [promoMesaLoading, setPromoMesaLoading] = useState(false);
  const promoMesaSubmittingRef = useRef(false);

  // Buffet Mesa Hooks
  const mesasQuery = useMesas();
  const crearMesaMutation = useCrearMesa();
  const cargarConsumo = useCargarConsumoMesa();
  const quitarConsumo = useQuitarConsumoMesa();
  const cerrarMesaVaciaMutation = useCerrarMesaVacia();
  const anularCobroMesa = useAnularCobroMesa();
  const [mesaVaciaTarget, setMesaVaciaTarget] = useState<BuffetMesa | null>(null);

  const selectedMesa = useMemo(() => {
    if (selectedMesaId === null) return null;
    return (mesasQuery.data ?? []).find((m) => m.id === selectedMesaId) ?? null;
  }, [mesasQuery.data, selectedMesaId]);

  // Clean selected mesa if it was closed
  useEffect(() => {
    if (selectedMesaId !== null && !selectedMesa) {
      setSelectedMesaId(null);
    }
  }, [selectedMesa, selectedMesaId]);

  // Banner feedback
  const [lastSale, setLastSale] = useState<{ total?: number; msg?: string } | null>(null);
  useEffect(() => {
    if (lastSale === null) return;
    const id = window.setTimeout(() => setLastSale(null), 5000);
    return () => window.clearTimeout(id);
  }, [lastSale]);

  function addOneMostrador(productoId: number): void {
    setLastSale(null);
    setCart((prev) => {
      const next = new Map(prev);
      next.set(productoId, (prev.get(productoId) ?? 0) + 1);
      return next;
    });
  }

  async function addPromoMesa(promo: PromoBuffet): Promise<void> {
    if (!selectedMesaId || !selectedMesa || promoMesaSubmittingRef.current) return;
    setPromoMesaError(null);

    const faltantes = promo.items.flatMap((item) => {
      const producto = productos.find((candidate) => candidate.id === item.producto_id);
      // En mesa el stock ya descuenta lo cargado → stock_actual ES lo
      // disponible; no hay que restar lo que ya está en la mesa.
      const stockDisponible = Math.max(0, producto?.stock_actual ?? 0);

      if (!producto?.activo || stockDisponible < item.cantidad) {
        return [`${producto?.nombre ?? 'Producto inactivo'} (hay ${stockDisponible}, necesita ${item.cantidad})`];
      }
      return [];
    });

    if (faltantes.length > 0) {
      setPromoMesaError(`No se pudo cargar "${promo.nombre}". Stock insuficiente: ${faltantes.join(' · ')}.`);
      return;
    }

    promoMesaSubmittingRef.current = true;
    setPromoMesaLoading(true);
    try {
      for (const item of promo.items) {
        await cargarConsumo.mutateAsync({
          mesaId: selectedMesaId,
          productoId: item.producto_id,
          cantidad: item.cantidad,
        });
      }
    } catch (error) {
      setPromoMesaError(
        error instanceof Error
          ? `No se pudo completar la promo "${promo.nombre}": ${error.message}`
          : `No se pudo completar la promo "${promo.nombre}".`,
      );
    } finally {
      promoMesaSubmittingRef.current = false;
      setPromoMesaLoading(false);
    }
  }

  function addPromoMostrador(promo: PromoBuffet): void {
    setLastSale(null);
    setCart((prev) => {
      const next = new Map(prev);
      for (const item of promo.items) {
        next.set(item.producto_id, (next.get(item.producto_id) ?? 0) + item.cantidad);
      }
      return next;
    });
  }

  function decrementOneMostrador(productoId: number): void {
    setCart((prev) => {
      const next = new Map(prev);
      const current = prev.get(productoId) ?? 0;
      if (current <= 1) next.delete(productoId);
      else next.set(productoId, current - 1);
      return next;
    });
  }

  function incrementOneMostrador(productoId: number): void {
    setCart((prev) => {
      const next = new Map(prev);
      next.set(productoId, (prev.get(productoId) ?? 0) + 1);
      return next;
    });
  }

  // Handle addition in active mesa
  async function addOneMesa(productoId: number): Promise<void> {
    if (!selectedMesaId) return;
    setPromoMesaError(null);
    setLastSale(null);
    try {
      await cargarConsumo.mutateAsync({
        mesaId: selectedMesaId,
        productoId,
        cantidad: 1,
      });
    } catch (error) {
      setPromoMesaError(
        error instanceof Error ? error.message : 'No se pudo cargar el consumo.',
      );
    }
  }

  async function decrementOneMesa(productoId: number): Promise<void> {
    if (!selectedMesaId) return;
    try {
      await quitarConsumo.mutateAsync({
        mesaId: selectedMesaId,
        productoId,
        cantidad: 1,
      });
    } catch (error) {
      setPromoMesaError(
        error instanceof Error ? error.message : 'No se pudo quitar el consumo.',
      );
    }
  }

  async function incrementOneMesa(productoId: number): Promise<void> {
    if (!selectedMesaId) return;
    setPromoMesaError(null);
    try {
      await cargarConsumo.mutateAsync({
        mesaId: selectedMesaId,
        productoId,
        cantidad: 1,
      });
    } catch (error) {
      setPromoMesaError(
        error instanceof Error ? error.message : 'No se pudo cargar el consumo.',
      );
    }
  }

  function clearCartMostrador(): void {
    setCart(new Map());
  }

  // Enrich cart items for the counter sale
  const itemsMostrador: VentaItemEnriquecido[] = useMemo(() => {
    const result: VentaItemEnriquecido[] = [];
    for (const [id, cantidad] of cart.entries()) {
      const producto = productos.find((p) => p.id === id);
      if (!producto) continue;
      result.push({
        producto,
        cantidad,
        subtotal: producto.precio * cantidad,
      });
    }
    return result;
  }, [cart, productos]);

  const totalMostrador = useMemo(
    () => itemsMostrador.reduce((sum, i) => sum + i.subtotal, 0),
    [itemsMostrador],
  );

  // Enrich items for the selected mesa
  const itemsMesa: VentaItemEnriquecido[] = useMemo(() => {
    if (!selectedMesa) return [];
    return selectedMesa.consumos
      .filter((c) => c.producto !== null)
      .map((c) => {
        const prod = c.producto!;
        const prodConStock = productos.find((p) => p.id === prod.id);
        return {
          producto: prodConStock || {
            id: prod.id,
            nombre: prod.nombre,
            precio: prod.precio,
            costo: prod.costo,
            stock_actual: 0,
            club_id: selectedMesa.club_id,
            linea: 'buffet' as const,
            categoria: 'bebidas',
            stock_minimo: 0,
            activo: true,
            fecha_alta: new Date().toISOString(),
          },
          cantidad: c.cantidad,
          subtotal: prod.precio * c.cantidad,
        };
      });
  }, [selectedMesa, productos]);

  const totalMesa = useMemo(
    () => itemsMesa.reduce((sum, i) => sum + i.subtotal, 0),
    [itemsMesa],
  );

  // Cierre directo desde la card de "Mesas abiertas":
  // vacía → confirma cierre sin cobro; con consumos → abre el cobro.
  function handleCerrarMesaDesdeCard(mesa: BuffetMesa): void {
    if (!canEdit) return;
    if (mesa.consumos.length === 0) {
      setMesaVaciaTarget(mesa);
    } else {
      setSelectedMesaId(mesa.id);
      setCerrarMesaOpen(true);
    }
  }

  async function handleCreateMesa(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!nuevaMesaName.trim()) return;
    try {
      const created = await crearMesaMutation.mutateAsync(nuevaMesaName);
      setNuevaMesaName('');
      setNuevaMesaOpen(false);
      setSelectedMesaId(created.id);
    } catch {
      // handled by mutation state
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            Buffet / Bar
          </h1>
          <p className="text-sm text-muted-foreground">
            Gestioná ventas rápidas en mostrador o consumos acumulados por mesas activas del salón.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          {canEdit && (
            <Button type="button" variant="outline" size="sm" onClick={() => setImportarStockOpen(true)}>
              <FileSpreadsheet />
              Importar Excel
            </Button>
          )}
        {/* Tab switcher */}
        <div className="inline-flex h-auto flex-wrap items-center justify-center rounded-lg bg-muted p-1 text-muted-foreground">
          <button
            type="button"
            onClick={() => {
              setActiveTab('mostrador');
              setSelectedMesaId(null);
            }}
            className={`inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              activeTab === 'mostrador'
                ? 'bg-background text-foreground shadow-sm'
                : 'hover:bg-background/50 hover:text-foreground'
            }`}
          >
            Venta Directa
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('mesas')}
            className={`inline-flex items-center justify-center whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              activeTab === 'mesas'
                ? 'bg-background text-foreground shadow-sm'
                : 'hover:bg-background/50 hover:text-foreground'
            }`}
          >
            Mesas Activas
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('promos');
              setSelectedMesaId(null);
            }}
            className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
              activeTab === 'promos'
                ? 'bg-background text-foreground shadow-sm'
                : 'hover:bg-background/50 hover:text-foreground'
            }`}
          >
            <Tag className="h-3 w-3" />
            Promos
          </button>
          {puedeVerVentas && (
            <button
              type="button"
              onClick={() => {
                setActiveTab('ventas');
                setSelectedMesaId(null);
              }}
              className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
                activeTab === 'ventas'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'hover:bg-background/50 hover:text-foreground'
              }`}
            >
              <History className="h-3 w-3" />
              Ventas
            </button>
          )}
        </div>
        </div>
      </header>

      {lastSale && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border p-3 text-sm transition-all animate-in fade-in slide-in-from-top-1"
          style={{
            borderColor: 'hsl(var(--estado-pagada) / 0.3)',
            backgroundColor: 'hsl(var(--estado-pagada) / 0.08)',
          }}
        >
          <CheckCircle2
            className="h-4 w-4 shrink-0"
            style={{ color: 'hsl(var(--estado-pagada))' }}
            aria-hidden="true"
          />
          <span className="text-foreground">
            {lastSale.msg || 'Venta registrada por'}
            {lastSale.total !== undefined && (
              <> <span className="font-semibold tabular-nums">{currencyFmt.format(lastSale.total)}</span></>
            )}.
          </span>
        </div>
      )}

      {productosQuery.isLoading || (activeTab === 'mesas' && mesasQuery.isLoading) ? (
        <div className="space-y-3" aria-busy="true">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-16 animate-pulse rounded-xl border border-border bg-muted/30"
            />
          ))}
        </div>
      ) : productosQuery.error ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"
        >
          {productosQuery.error.message}
        </div>
      ) : (
        <>
          {activeTab === 'mostrador' && (
            <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
              <Catalogo
                productos={productos}
                cart={cart}
                onAdd={addOneMostrador}
                promos={promosQuery.data ?? []}
                onAddPromo={addPromoMostrador}
                readOnly={!canEdit}
              />
              <VentaActual
                items={itemsMostrador}
                total={totalMostrador}
                onIncrement={incrementOneMostrador}
                onDecrement={decrementOneMostrador}
                onCerrar={() => setCerrarOpen(true)}
                readOnly={!canEdit}
              />
            </div>
          )}

          {activeTab === 'mesas' && (
            <>
              {!selectedMesa ? (
                /* Grid list of open tables */
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                      Mesas abiertas ({(mesasQuery.data ?? []).length})
                    </span>
                    {canEdit && (
                      <Button
                        type="button"
                        onClick={() => setNuevaMesaOpen(true)}
                        size="sm"
                        className="rounded-lg"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Abrir Mesa
                      </Button>
                    )}
                  </div>

                  {(mesasQuery.data ?? []).length === 0 ? (
                    <div className="rounded-xl border border-dashed border-border p-12 text-center">
                      <UtensilsCrossed className="mx-auto h-8 w-8 text-muted-foreground/60" />
                      <h3 className="mt-4 text-sm font-semibold text-foreground">No hay mesas abiertas</h3>
                      <p className="mt-1 text-xs text-muted-foreground">
                        Abrí una mesa del bar/salón para empezar a cargar consumos y cobrarlos unificados al final.
                      </p>
                      {canEdit && (
                        <Button
                          type="button"
                          onClick={() => setNuevaMesaOpen(true)}
                          size="sm"
                          variant="outline"
                          className="mt-4 rounded-lg"
                        >
                          Abrir la primera mesa
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4">
                      {(mesasQuery.data ?? []).map((m) => {
                        const mTotal = m.consumos.reduce(
                          (sum, c) => sum + (c.producto?.precio ?? 0) * c.cantidad,
                          0,
                        );
                        const mAbonado = mesaCobrado(m);
                        const mPendiente = mesaPendiente(m);
                        return (
                          <div
                            key={m.id}
                            className="flex flex-col justify-between rounded-xl border border-border bg-card p-5 shadow-sm hover:shadow-md hover:border-primary/30 transition-all duration-200"
                          >
                            <div className="space-y-2">
                              <div className="flex items-start justify-between gap-2">
                                <h3 className="font-semibold text-base text-foreground leading-tight">{m.nombre}</h3>
                                <div className="flex items-center gap-1.5">
                                  {canEdit && (
                                    <button
                                      type="button"
                                      onClick={() => handleCerrarMesaDesdeCard(m)}
                                      title="Cerrar mesa"
                                      aria-label={`Cerrar ${m.nombre}`}
                                      className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                                  <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-medium ${
                                  m.consumos.length > 0
                                    ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                                    : 'bg-muted text-muted-foreground'
                                }`}>
                                  {m.consumos.length > 0 ? 'Con consumos' : 'Vacía'}
                                </span>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                <UtensilsCrossed className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
                                <span>{m.consumos.length} consumos cargados</span>
                              </div>
                              {mAbonado > 0 && (
                                <div className="flex items-center gap-2 text-[11px]">
                                  <span className="text-emerald-600 dark:text-emerald-400 tabular-nums">
                                    Abonado {currencyFmt.format(mAbonado)}
                                    {(m.cobros?.length ?? 0) > 0 && ` (${m.cobros!.length} abono${m.cobros!.length > 1 ? 's' : ''})`}
                                  </span>
                                  {mPendiente > 0.01 && (
                                    <span className="text-amber-600 dark:text-amber-400 tabular-nums">
                                      · debe {currencyFmt.format(mPendiente)}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="mt-5 flex items-center justify-between gap-3 border-t border-border/60 pt-4">
                              <div className="flex flex-col">
                                <span className="text-[10px] text-muted-foreground uppercase tracking-wider font-semibold">Total</span>
                                <span className={`text-base font-bold tabular-nums leading-none ${mTotal > 0 ? 'text-primary' : 'text-muted-foreground'}`}>
                                  {currencyFmt.format(mTotal)}
                                </span>
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                variant={mTotal > 0 ? 'default' : 'secondary'}
                                onClick={() => setSelectedMesaId(m.id)}
                                className="text-xs h-9 rounded-lg px-4 font-medium transition-all"
                              >
                                Ver / Cargar
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                /* Detail of selected table */
                <div className="space-y-4">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setSelectedMesaId(null)}
                      className="rounded-lg h-8 px-2 text-muted-foreground hover:text-foreground"
                    >
                      <ChevronLeft className="h-4 w-4" />
                      Volver a mesas
                    </Button>
                    <span className="text-sm text-muted-foreground">/</span>
                    <span className="font-semibold text-foreground">
                      Editando {selectedMesa?.nombre}
                    </span>
                  </div>
                  {promoMesaError && (
                    <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">
                      {promoMesaError}
                    </p>
                  )}
                  <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
                    <Catalogo
                      productos={productos}
                      cart={new Map(itemsMesa.map((i) => [i.producto.id, i.cantidad]))}
                      onAdd={addOneMesa}
                      promos={promosQuery.data ?? []}
                      onAddPromo={(promo) => void addPromoMesa(promo)}
                      disabled={cargarConsumo.isPending || promoMesaLoading}
                      readOnly={!canEdit}
                      descuentaAlAgregar
                    />
                    <VentaActual
                      items={itemsMesa}
                      total={totalMesa}
                      onIncrement={incrementOneMesa}
                      onDecrement={decrementOneMesa}
                      onCerrar={() => setCerrarMesaOpen(true)}
                      onCerrarVacia={() => setMesaVaciaTarget(selectedMesa)}
                      readOnly={!canEdit}
                      descuentaAlAgregar
                      cobros={selectedMesa.cobros}
                      abonado={mesaCobrado(selectedMesa)}
                      pendiente={mesaPendiente(selectedMesa)}
                      onCobrar={() => setCobrarMesaOpen(true)}
                      onAnularCobro={(cobroId) => {
                        void anularCobroMesa
                          .mutateAsync(cobroId)
                          .catch((err: unknown) =>
                            setPromoMesaError(
                              err instanceof Error
                                ? err.message
                                : 'No se pudo anular el cobro.',
                            ),
                          );
                      }}
                      anulandoCobro={anularCobroMesa.isPending}
                    />
                  </div>
                </div>
              )}

            </>
          )}

          {activeTab === 'promos' && (
            <PromosPanel productos={productos} canEdit={canEdit} />
          )}
          {activeTab === 'ventas' && puedeVerVentas && <HistorialVentas />}

          {(activeTab === 'mostrador' || activeTab === 'mesas') && promosQuery.error && (
            <p className="text-sm text-destructive" role="alert">
              No pudimos cargar las promos: {promosQuery.error.message}
            </p>
          )}
        </>
      )}

      {/* Counter sale billing dialog */}
      <CerrarVentaDialog
        open={cerrarOpen}
        onOpenChange={setCerrarOpen}
        items={itemsMostrador}
        total={totalMostrador}
        onSuccess={(venta) => {
          setCerrarOpen(false);
          clearCartMostrador();
          setLastSale({
            total: venta?.monto_total ?? 0,
            msg: venta ? 'Venta registrada por' : 'Cortesía registrada por',
          });
        }}
      />

      {/* Table billing dialog */}
      <CerrarVentaDialog
        open={cerrarMesaOpen}
        onOpenChange={setCerrarMesaOpen}
        mesa={selectedMesa}
        items={itemsMesa}
        total={totalMesa}
        onSuccess={(venta) => {
          setCerrarMesaOpen(false);
          setSelectedMesaId(null);
          setLastSale({
            total: venta?.monto_total ?? 0,
            msg: venta
              ? `${selectedMesa?.nombre ?? 'Mesa'} cobrada con éxito por`
              : `${selectedMesa?.nombre ?? 'Mesa'} cerrada (cortesía) por`,
          });
        }}
      />

      {/* Abono parcial de mesa (impacta caja en el momento) */}
      <CobrarMesaDialog
        open={cobrarMesaOpen}
        onOpenChange={setCobrarMesaOpen}
        mesa={selectedMesa}
      />

      {/* Cerrar mesa vacía sin registrar venta */}
      <Dialog
        open={mesaVaciaTarget !== null}
        onOpenChange={(open) => { if (!open) setMesaVaciaTarget(null); }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Cerrar {mesaVaciaTarget?.nombre ?? 'mesa'}</DialogTitle>
            <DialogDescription>
              La mesa no tiene consumos cargados. Se va a cerrar sin registrar venta.
            </DialogDescription>
          </DialogHeader>
          {cerrarMesaVaciaMutation.isError && (
            <p className="text-sm text-destructive" role="alert">
              {cerrarMesaVaciaMutation.error.message}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setMesaVaciaTarget(null)}
              disabled={cerrarMesaVaciaMutation.isPending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              onClick={async () => {
                if (!mesaVaciaTarget) return;
                await cerrarMesaVaciaMutation.mutateAsync(mesaVaciaTarget.id);
                setMesaVaciaTarget(null);
                setSelectedMesaId(null);
                setLastSale({ msg: `${mesaVaciaTarget.nombre} cerrada sin cobro.` });
              }}
              disabled={cerrarMesaVaciaMutation.isPending}
            >
              {cerrarMesaVaciaMutation.isPending ? 'Cerrando…' : 'Cerrar mesa'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImportarStockDialog
        open={importarStockOpen}
        onOpenChange={setImportarStockOpen}
        onSuccess={(result, sede) => {
          setLastSale({
            msg: `Stock ${sede} importado: ${result.creados} productos nuevos, ${result.actualizados} actualizados`,
          });
        }}
      />

      {/* Open table Dialog */}
      <Dialog open={nuevaMesaOpen} onOpenChange={setNuevaMesaOpen}>
        <DialogContent className="max-w-sm">
          <form onSubmit={handleCreateMesa} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Abrir mesa del bar</DialogTitle>
              <DialogDescription>
                Ingresá un nombre identificador (ej. "Mesa 5", "Barra", "Santiago").
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-2">
              <Label htmlFor="mesa-nombre-input">Nombre / Identificador</Label>
              <Input
                id="mesa-nombre-input"
                type="text"
                required
                maxLength={40}
                value={nuevaMesaName}
                onChange={(e) => setNuevaMesaName(e.target.value)}
                placeholder="Mesa 10…"
                disabled={crearMesaMutation.isPending}
              />
              {crearMesaMutation.error && (
                <p className="text-xs text-destructive">
                  {crearMesaMutation.error.message}
                </p>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setNuevaMesaOpen(false)}
                disabled={crearMesaMutation.isPending}
              >
                Cancelar
              </Button>
              <Button type="submit" disabled={crearMesaMutation.isPending}>
                {crearMesaMutation.isPending ? 'Abriendo...' : 'Abrir Mesa'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
