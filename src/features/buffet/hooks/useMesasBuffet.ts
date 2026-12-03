import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { useSession } from '@/features/auth';
import { PRODUCTOS_CON_STOCK_QUERY_KEY } from '@/features/configuracion/hooks/useProductosConStock';
import type { MedioPago, Venta } from '@/types/database';

export interface BuffetMesaConsumo {
  id: number;
  club_id: number;
  mesa_id: number;
  producto_id: number;
  cantidad: number;
  creada_at: string;
  /** Null si el producto fue borrado o la RLS lo oculta — el consumo queda
   *  huérfano (no se puede tarifar ni mostrar). */
  producto: {
    id: number;
    nombre: string;
    precio: number;
    costo: number;
  } | null;
}

export interface BuffetMesaCobro {
  id: number;
  club_id: number;
  mesa_id: number;
  venta_id: number | null;
  monto: number;
  medio_pago: string;
  cuenta_id: number | null;
  turno_caja_id: number | null;
  jugador_id: number | null;
  usuario_id: string | null;
  observaciones: string | null;
  fecha_hora: string;
}

export interface BuffetMesa {
  id: number;
  club_id: number;
  nombre: string;
  abierta: boolean;
  creada_at: string;
  cerrada_at: string | null;
  venta_id: number | null;
  consumos: BuffetMesaConsumo[];
  cobros: BuffetMesaCobro[];
}

/** Total de la mesa a precios actuales de los productos. */
export function mesaTotal(mesa: BuffetMesa): number {
  return mesa.consumos.reduce(
    (sum, c) => sum + (c.producto?.precio ?? 0) * c.cantidad,
    0,
  );
}

/** Ya abonado (suma de buffet_mesa_cobros). */
export function mesaCobrado(mesa: BuffetMesa): number {
  return (mesa.cobros ?? []).reduce((sum, c) => sum + Number(c.monto), 0);
}

/** Saldo pendiente de la mesa (total − abonado, mínimo 0). */
export function mesaPendiente(mesa: BuffetMesa): number {
  return Math.max(0, mesaTotal(mesa) - mesaCobrado(mesa));
}

export function useMesas() {
  const { club } = useSession();

  return useQuery<BuffetMesa[], Error>({
    queryKey: ['buffet-mesas', club?.id],
    queryFn: async () => {
      if (!club) return [];

      const { data, error } = await supabase
        .from('buffet_mesas')
        .select(`
          *,
          consumos:buffet_mesa_consumos(
            *,
            producto:productos(*)
          ),
          cobros:buffet_mesa_cobros(*)
        `)
        .eq('club_id', club.id)
        .eq('abierta', true)
        .order('creada_at', { ascending: false });

      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as BuffetMesa[];
    },
    enabled: !!club,
  });
}

export function useCrearMesa() {
  const { club } = useSession();
  const queryClient = useQueryClient();

  return useMutation<BuffetMesa, Error, string>({
    mutationFn: async (nombre: string) => {
      if (!club) throw new Error('No hay sesión activa.');

      const { data, error } = await supabase
        .from('buffet_mesas')
        .insert({
          club_id: club.id,
          nombre: nombre.trim(),
          abierta: true,
        })
        .select()
        .single();

      if (error) throw new Error(mapPostgrestError(error));
      return data as BuffetMesa;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
    },
  });
}

export interface CargarConsumoInput {
  mesaId: number;
  productoId: number;
  cantidad: number;
}

export function useCargarConsumoMesa() {
  const queryClient = useQueryClient();

  return useMutation<BuffetMesaConsumo, Error, CargarConsumoInput>({
    mutationFn: async ({ mesaId, productoId, cantidad }) => {
      // RPC atómica: upsert del consumo + descuento de stock inmediato
      // (fuente 'mesa_consumo'). Antes era INSERT/UPDATE directo y el
      // stock recién se movía al cerrar la venta.
      const { data, error } = await supabase.rpc('fn_cargar_consumo_mesa', {
        p_mesa_id: mesaId,
        p_producto_id: productoId,
        p_cantidad: cantidad,
      });

      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('No recibimos confirmación del consumo.');
      return data as BuffetMesaConsumo;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
      // El stock baja en el momento del cargo → refrescar catálogo y
      // movimientos para que el descuento se vea sin cerrar la venta.
      void queryClient.invalidateQueries({ queryKey: PRODUCTOS_CON_STOCK_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
    },
  });
}

export interface QuitarConsumoInput {
  mesaId: number;
  productoId: number;
  cantidad: number; // Cantidad a restar
}

export function useQuitarConsumoMesa() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, QuitarConsumoInput>({
    mutationFn: async ({ mesaId, productoId, cantidad }) => {
      // RPC atómica: reduce/elimina el consumo y repone el stock
      // (fuente 'reposicion_mesa_consumo').
      const { error } = await supabase.rpc('fn_quitar_consumo_mesa', {
        p_mesa_id: mesaId,
        p_producto_id: productoId,
        p_cantidad: cantidad,
      });

      if (error) throw new Error(mapPostgrestError(error));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
      void queryClient.invalidateQueries({ queryKey: PRODUCTOS_CON_STOCK_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
    },
  });
}

export function useCerrarMesaVacia() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, number>({
    mutationFn: async (mesaId: number) => {
      const { error } = await supabase
        .from('buffet_mesas')
        .update({
          abierta: false,
          cerrada_at: new Date().toISOString(),
          venta_id: null,
        })
        .eq('id', mesaId);

      if (error) throw new Error(mapPostgrestError(error));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
    },
  });
}

export interface CobrarMesaInput {
  mesaId: number;
  monto: number;
  /** Medio de pago (obligatorio si no hay cuenta explícita). */
  medioPago: string | null;
  cuentaId: number | null;
  jugadorId: number | null;
  observaciones: string;
}

/**
 * Abono parcial sobre una mesa abierta (0188). Cada cobro impacta caja
 * y cuentas EN EL MOMENTO — igual que los cobros de turno — aunque la
 * mesa siga abierta o se cierre otro día.
 */
export function useCobrarMesa() {
  const queryClient = useQueryClient();

  return useMutation<BuffetMesaCobro, Error, CobrarMesaInput>({
    mutationFn: async ({ mesaId, monto, medioPago, cuentaId, jugadorId, observaciones }) => {
      const { data, error } = await supabase.rpc('fn_cobrar_mesa', {
        p_mesa_id: mesaId,
        p_monto: monto,
        p_medio_pago: medioPago,
        p_cuenta_id: cuentaId,
        p_jugador_id: jugadorId,
        p_observaciones: observaciones.trim() === '' ? null : observaciones.trim(),
      });

      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('No recibimos confirmación del cobro.');
      return data as BuffetMesaCobro;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-movimientos'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-abierta-resumen'] });
      void queryClient.invalidateQueries({ queryKey: ['movimientos_cuentas'] });
    },
  });
}

export function useAnularCobroMesa() {
  const queryClient = useQueryClient();

  return useMutation<void, Error, number>({
    mutationFn: async (cobroId: number) => {
      const { error } = await supabase.rpc('fn_anular_cobro_mesa', {
        p_cobro_id: cobroId,
      });
      if (error) throw new Error(mapPostgrestError(error));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-movimientos'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-abierta-resumen'] });
      void queryClient.invalidateQueries({ queryKey: ['movimientos_cuentas'] });
    },
  });
}

export interface CerrarMesaInput {
  mesaId: number;
  medioPago: MedioPago | null;
  cuentaId?: number | null;
  observaciones: string | null;
  jugadorId: number | null;
  /** Pagos del saldo restante (modo mixto). Null = pago único. */
  pagos?: Array<{
    medio_pago: MedioPago;
    monto: number;
    cuenta_id?: number | null;
    jugador_id?: number | null;
  }> | null;
}

/**
 * Cierre de mesa con abonos previos (0188, RPC `fn_cerrar_venta_mesa`).
 * La venta se crea por el TOTAL de consumos pero venta_pagos solo
 * registra el saldo restante — los abonos ya están en
 * buffet_mesa_cobros con su propio turno/cuenta.
 */
export function useCerrarMesa() {
  const queryClient = useQueryClient();

  return useMutation<Venta, Error, CerrarMesaInput>({
    mutationFn: async ({ mesaId, medioPago, cuentaId, observaciones, jugadorId, pagos }) => {
      const { data, error } = await supabase.rpc('fn_cerrar_venta_mesa', {
        p_mesa_id: mesaId,
        p_medio_pago: medioPago,
        p_cuenta_id: cuentaId ?? null,
        p_observaciones:
          observaciones == null || observaciones.trim() === ''
            ? null
            : observaciones.trim(),
        p_jugador_id: jugadorId,
        p_pagos: pagos && pagos.length > 0 ? pagos : null,
      });

      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('No recibimos confirmación de la venta registrada.');

      return data as Venta;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buffet-mesas'] });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-movimientos'] });
      void queryClient.invalidateQueries({ queryKey: ['caja-abierta-resumen'] });
      void queryClient.invalidateQueries({ queryKey: ['movimientos_cuentas'] });
      void queryClient.invalidateQueries({ queryKey: ['buffet', 'ventas'] });
    },
  });
}
