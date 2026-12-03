import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import {
  topProductosVendidos,
  totalesPorUnidad,
  type ProductoVendido,
  type TotalesUnidad,
} from '../utils/informeTurno';
import type {
  CobroClaseRaw,
  MesaCobroRaw,
  PagoReservaRaw,
  PagoVentaRaw,
} from './fetchCobrosInforme';

export interface DetalleVentas {
  unidades: TotalesUnidad;
  topProductos: ProductoVendido[];
  /** Margen bruto POS: Σ(subtotal − costo_unitario×cantidad) sobre items
   *  con costo cargado (costo NULL = no calculable, se excluye). */
  margenPositivo: number;
  margenBase: number;
  /** Unidades y monto de insumos facturados (POS + consumos turno +
   *  consumos clase del alcance). */
  insumosUnidades: number;
  insumosMonto: number;
}

/**
 * Desglose por unidad de negocio (regla de oro) + ranking de productos
 * más vendidos para un conjunto de cobros ya atribuidos.
 *
 *   - Canchas  ← reserva_pagos.monto_alquiler
 *   - Clases   ← clase_cobros.monto_clase (fallback monto)
 *   - Buffet/Shop ← reserva_consumos.linea + clase_consumos.linea +
 *     venta_items.linea (consumos del turno y de clase se toman de las
 *     reservas/clases cobradas; ventas solo de ventas activas).
 */
export async function fetchDetalleVentas(input: {
  pagosReserva: PagoReservaRaw[];
  cobrosClase: CobroClaseRaw[];
  ventaIds: number[];
  /** 0188: abonos de mesas buffet en la ventana. */
  mesaCobros?: MesaCobroRaw[];
  /** 0188: venta_pagos crudos (para ventas de mesa cobradas en varios días). */
  pagosVenta?: PagoVentaRaw[];
}): Promise<DetalleVentas> {
  const { pagosReserva, cobrosClase, ventaIds } = input;
  const mesaCobros = input.mesaCobros ?? [];
  const pagosVenta = input.pagosVenta ?? [];

  const reservaIds = [
    ...new Set(
      pagosReserva
        .filter((p) => p.tipo !== 'reembolso')
        .map((p) => p.reserva_id),
    ),
  ];
  const claseKeys = [
    ...new Set(cobrosClase.map((c) => `${c.clase_id}|${c.fecha}`)),
  ];
  const claseIds = [...new Set(cobrosClase.map((c) => c.clase_id))];

  // 0188: ventas de mesa = ventas que tienen abonos en buffet_mesa_cobros.
  // Su dinero se cobró en varios días (abonos + venta_pagos del cierre),
  // así que las unidades se atribuyen PRORRATEANDO cada cobro sobre los
  // items de la venta en vez de contar la venta entera el día del cierre.
  const mesaVentaIdsArr = [
    ...new Set(
      mesaCobros
        .map((c) => c.venta_id)
        .filter((v): v is number => v !== null),
    ),
  ];
  const mesaVentaIdsSet = new Set(mesaVentaIdsArr);
  const mesaIdsAbiertos = [
    ...new Set(
      mesaCobros.filter((c) => c.venta_id === null).map((c) => c.mesa_id),
    ),
  ];
  // venta_items/ventas de mesas ya cerradas aunque no tengan pago en la
  // ventana (mesa 100% abonada → venta_pagos vacío → venta_id fuera).
  const extraVentaIds = mesaVentaIdsArr.filter((id) => !ventaIds.includes(id));
  const ventaIdsFetch = [
    ...new Set([...ventaIds, ...extraVentaIds]),
  ];

  const [consTurnoRes, consClaseRes, itemsVentaRes, ventasInfoRes, mesaConsRes] =
    await Promise.all([
      reservaIds.length > 0
        ? supabase
            .from('reserva_consumos')
            .select('reserva_id, producto_nombre, cantidad, subtotal, linea')
            .in('reserva_id', reservaIds)
        : Promise.resolve({ data: [], error: null }),
      claseIds.length > 0
        ? supabase
            .from('clase_consumos')
            .select(
              'clase_id, fecha, producto_nombre, cantidad, subtotal, linea',
            )
            .in('clase_id', claseIds)
        : Promise.resolve({ data: [], error: null }),
      ventaIdsFetch.length > 0
        ? supabase
            .from('venta_items')
            .select(
              'venta_id, producto_nombre, cantidad, subtotal, costo_unitario, linea',
            )
            .in('venta_id', ventaIdsFetch)
        : Promise.resolve({ data: [], error: null }),
      ventaIdsFetch.length > 0
        ? supabase
            .from('ventas')
            .select('id, activa')
            .in('id', ventaIdsFetch)
        : Promise.resolve({ data: [], error: null }),
      // Consumos de mesas abiertas con abonos (sin venta todavía).
      mesaIdsAbiertos.length > 0
        ? supabase
            .from('buffet_mesa_consumos')
            .select(
              'mesa_id, cantidad, producto:productos(nombre, precio, costo, linea)',
            )
            .in('mesa_id', mesaIdsAbiertos)
        : Promise.resolve({ data: [], error: null }),
    ]);

  for (const r of [
    consTurnoRes,
    consClaseRes,
    itemsVentaRes,
    ventasInfoRes,
    mesaConsRes,
  ]) {
    if (r.error) throw new Error(mapPostgrestError(r.error));
  }

  const activasSet = new Set(
    ((ventasInfoRes.data ?? []) as Array<{ id: number; activa: boolean }>)
      .filter((v) => v.activa)
      .map((v) => v.id),
  );
  const claseKeysSet = new Set(claseKeys);

  const consumosReserva = (
    (consTurnoRes.data ?? []) as Array<{
      reserva_id: number;
      linea: string;
      subtotal: number;
    }>
  ).map((c) => ({ linea: c.linea, subtotal: Number(c.subtotal) }));

  const consumosClaseFilas = (
    (consClaseRes.data ?? []) as Array<{
      clase_id: number;
      fecha: string;
      linea: string;
      subtotal: number;
      producto_nombre: string;
      cantidad: number;
    }>
  ).filter((c) => claseKeysSet.has(`${c.clase_id}|${c.fecha}`));

  const consumosClase = consumosClaseFilas.map((c) => ({
    linea: c.linea,
    subtotal: Number(c.subtotal),
  }));

  // Las ventas de mesa se excluyen del camino genérico: su dinero se
  // cobró en varios días y las unidades se prorratean por cobro (ver
  // `itemsMesaPseudo` más abajo).
  const itemsVentaFilas = (
    (itemsVentaRes.data ?? []) as Array<{
      venta_id: number;
      producto_nombre: string;
      cantidad: number;
      subtotal: number;
      costo_unitario: number | null;
      linea: string;
    }>
  ).filter(
    (it) => activasSet.has(it.venta_id) && !mesaVentaIdsSet.has(it.venta_id),
  );

  // ── Items prorrateados de mesas (0188) ────────────────────────────
  // Cada abono (buffet_mesa_cobros) y cada venta_pago del saldo
  // restante se reparte proporcionalmente sobre los items de la venta
  // (o los consumos actuales si la mesa sigue abierta). Así el día que
  // se cobró cada peso es el día que "devenga" sus unidades — igual
  // que clase_cobros.monto_clase.
  interface ItemBase {
    producto_nombre: string;
    cantidad: number;
    subtotal: number;
    costo_unitario: number | null;
    linea: string;
  }
  const itemsPorVenta = new Map<number, ItemBase[]>();
  for (const it of (itemsVentaRes.data ?? []) as Array<{
    venta_id: number;
    producto_nombre: string;
    cantidad: number;
    subtotal: number;
    costo_unitario: number | null;
    linea: string;
  }>) {
    if (!activasSet.has(it.venta_id)) continue;
    const arr = itemsPorVenta.get(it.venta_id) ?? [];
    arr.push({
      producto_nombre: it.producto_nombre,
      cantidad: Number(it.cantidad),
      subtotal: Number(it.subtotal),
      costo_unitario:
        it.costo_unitario === null || it.costo_unitario === undefined
          ? null
          : Number(it.costo_unitario),
      linea: it.linea,
    });
    itemsPorVenta.set(it.venta_id, arr);
  }

  const itemsPorMesa = new Map<number, ItemBase[]>();
  for (const mc of (mesaConsRes.data ?? []) as unknown as Array<{
    mesa_id: number;
    cantidad: number;
    producto: {
      nombre: string;
      precio: number;
      costo: number | null;
      linea: string;
    } | null;
  }>) {
    const p = mc.producto;
    if (!p) continue;
    const arr = itemsPorMesa.get(mc.mesa_id) ?? [];
    arr.push({
      producto_nombre: p.nombre,
      cantidad: Number(mc.cantidad),
      subtotal: Number(p.precio) * Number(mc.cantidad),
      costo_unitario: p.costo === null ? null : Number(p.costo),
      linea: p.linea,
    });
    itemsPorMesa.set(mc.mesa_id, arr);
  }

  const itemsMesaPseudo: Array<{
    venta_id: number;
    producto_nombre: string;
    cantidad: number;
    subtotal: number;
    costo_unitario: number | null;
    linea: string;
  }> = [];

  function expandirCobroMesa(
    monto: number,
    base: ItemBase[] | undefined,
    ventaRef: number,
  ): void {
    if (!base || base.length === 0 || monto <= 0) return;
    const totalBase = base.reduce((a, i) => a + i.subtotal, 0);
    if (totalBase <= 0.01) return;
    const share = monto / totalBase;
    for (const it of base) {
      itemsMesaPseudo.push({
        venta_id: ventaRef,
        producto_nombre: it.producto_nombre,
        cantidad: it.cantidad * share,
        subtotal: it.subtotal * share,
        costo_unitario: it.costo_unitario,
        linea: it.linea,
      });
    }
  }

  for (const mc of mesaCobros) {
    if (mc.venta_id !== null) {
      expandirCobroMesa(mc.monto, itemsPorVenta.get(mc.venta_id), mc.venta_id);
    } else {
      expandirCobroMesa(mc.monto, itemsPorMesa.get(mc.mesa_id), -mc.mesa_id);
    }
  }
  for (const pago of pagosVenta) {
    if (mesaVentaIdsSet.has(pago.venta_id)) {
      expandirCobroMesa(
        pago.monto,
        itemsPorVenta.get(pago.venta_id),
        pago.venta_id,
      );
    }
  }

  const itemsVentaConMesa = [...itemsVentaFilas, ...itemsMesaPseudo];

  const unidades = totalesPorUnidad({
    pagosReserva: pagosReserva.map((p) => ({
      monto_alquiler:
        Number(p.monto_alquiler) * (p.tipo === 'reembolso' ? -1 : 1),
      monto_consumo: Number(p.monto_consumo),
    })),
    cobrosClase: cobrosClase.map((c) => ({
      monto: Number(c.monto),
      monto_clase: c.monto_clase,
    })),
    consumosReserva,
    consumosClase,
    itemsVenta: itemsVentaConMesa.map((it) => ({
      linea: it.linea,
      subtotal: it.subtotal,
    })),
  });

  // Margen e insumos sobre el mismo universo (POS activas + consumos).
  let margenPositivo = 0;
  let margenBase = 0;
  for (const it of itemsVentaConMesa) {
    const sub = Number(it.subtotal);
    margenBase += sub;
    if (it.costo_unitario !== null && it.costo_unitario !== undefined) {
      margenPositivo += sub - Number(it.costo_unitario) * Number(it.cantidad);
    }
  }
  const insumosUnidades =
    itemsVentaConMesa.reduce((a, it) => a + (Number(it.cantidad) || 0), 0) +
    (consTurnoRes.data ?? []).reduce(
      (a, c) => a + (Number((c as { cantidad: number }).cantidad) || 0),
      0,
    ) +
    consumosClaseFilas.reduce(
      (a, c) => a + (Number(c.cantidad) || 0),
      0,
    );
  const insumosMonto =
    itemsVentaConMesa.reduce((a, it) => a + Number(it.subtotal), 0) +
    (consTurnoRes.data ?? []).reduce(
      (a, c) => a + Number((c as { subtotal: number }).subtotal),
      0,
    ) +
    consumosClaseFilas.reduce((a, c) => a + Number(c.subtotal), 0);

  const topItems = [
    ...((consTurnoRes.data ?? []) as Array<{
      producto_nombre: string;
      cantidad: number;
      subtotal: number;
    }>),
    ...consumosClaseFilas,
    ...itemsVentaConMesa,
  ];

  return {
    unidades,
    topProductos: topProductosVendidos(topItems),
    margenPositivo,
    margenBase,
    insumosUnidades,
    insumosMonto,
  };
}
