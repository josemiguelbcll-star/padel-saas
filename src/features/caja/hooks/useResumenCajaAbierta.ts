import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';

export interface ResumenCaja {
  apertura: number;
  cobros_reservas: number;   // efectivo de reserva_pagos (reembolsos restan)
  cobros_ventas: number;     // efectivo de ventas (buffet)
  cobros_clases: number;     // efectivo de clase_cobros
  entradas_cobros: number;   // suma de las 3 anteriores
  ajustes_positivos: number; // movimientos manuales tipo ajuste_positivo
  salidas: number;           // retiros + pago_proveedor + ajuste_negativo
  esperado: number;          // apertura + entradas + ajustes − salidas
  count_cobros_efectivo: number;
  count_salidas: number;
}

export const CAJA_RESUMEN_QUERY_KEY = (turnoCajaId: number) =>
  ['caja', 'resumen', turnoCajaId] as const;

/**
 * Calcula el resumen en vivo de la caja abierta (apertura + cobros en
 * efectivo + ajustes manuales − salidas = esperado).
 *
 * Hace 4 queries paralelas + 1 de la caja:
 *   1. apertura: turnos_caja.monto_apertura
 *   2. cobros de reserva_pagos asociados a esta caja (tipo='reembolso'
 *      resta — regla de oro de fn_cerrar_caja)
 *   3. ventas asociadas a esta caja
 *   4. clase_cobros asociados a esta caja
 *   5. movimientos manuales de esta caja
 *
 * Mismo cálculo que `fn_cerrar_caja` server-side, replicado en JS para
 * mostrar el esperado en vivo SIN cerrar la caja. La RPC sigue siendo
 * la fuente de verdad al momento del cierre (lock + recalculo atómico).
 *
 * Filtro server-side por `turno_caja_id`: desde 0058, esta FK se asigna
 * cuando la cuenta de destino tiene `es_caja_fisica=true`, que es la
 * fuente de verdad compartida con `fn_cerrar_caja`.
 */
export function useResumenCajaAbierta(
  turnoCajaId: number | null,
): UseQueryResult<ResumenCaja | null, Error> {
  return useQuery<ResumenCaja | null, Error>({
    queryKey: turnoCajaId
      ? CAJA_RESUMEN_QUERY_KEY(turnoCajaId)
      : ['caja', 'resumen', 'null'],
    enabled: turnoCajaId !== null,
    queryFn: async () => {
      if (!turnoCajaId) return null;

      const [cajaRes, pagosRes, clasesRes, movRes, mesaCobrosRes] =
        await Promise.all([
          supabase
            .from('turnos_caja')
            .select('monto_apertura')
            .eq('id', turnoCajaId)
            .maybeSingle(),
          supabase
            .from('reserva_pagos')
            .select('monto, tipo')
            .eq('turno_caja_id', turnoCajaId),
          supabase
            .from('clase_cobros')
            .select('monto')
            .eq('turno_caja_id', turnoCajaId),
          supabase
            .from('caja_movimientos_manuales')
            .select('tipo, monto')
            .eq('turno_caja_id', turnoCajaId),
          // 0188: abonos de mesas buffet — cada cobro parcial entra al
          // cajón en el momento, igual que venta_pagos.
          supabase
            .from('buffet_mesa_cobros')
            .select('monto')
            .eq('turno_caja_id', turnoCajaId),
        ]);

      const results = [cajaRes, pagosRes, clasesRes, movRes, mesaCobrosRes];
      for (const r of results) {
        if (r.error) throw new Error(mapPostgrestError(r.error));
      }

      // Cobros de ventas de esta caja física: consultamos venta_pagos para
      // soportar pagos divididos y distinguir las cuentas realmente atadas a caja.
      // Fallback transparente a ventas si la tabla venta_pagos aún no existe.
      let cobros_ventas = 0;
      let count_ventas = 0;

      const vpRes = await supabase
        .from('venta_pagos')
        .select('monto')
        .eq('turno_caja_id', turnoCajaId);

      if (!vpRes.error && vpRes.data) {
        cobros_ventas = vpRes.data.reduce((acc, v) => acc + Number(v.monto), 0);
        count_ventas = vpRes.data.length;
      } else {
        const vRes = await supabase
          .from('ventas')
          .select('monto_total')
          .eq('turno_caja_id', turnoCajaId);
        if (vRes.data) {
          cobros_ventas = vRes.data.reduce((acc, v) => acc + Number(v.monto_total), 0);
          count_ventas = vRes.data.length;
        }
      }

      // Abonos de mesas con turno_caja_id (cuenta caja física).
      const mesaCobros = (mesaCobrosRes.data ?? []) as Array<{ monto: number }>;
      cobros_ventas += mesaCobros.reduce((acc, c) => acc + Number(c.monto), 0);
      count_ventas += mesaCobros.length;

      if (!cajaRes.data) return null;
      const apertura = Number(
        (cajaRes.data as { monto_apertura: number }).monto_apertura,
      );

      const pagos =
        (pagosRes.data ?? []) as Array<{ monto: number; tipo: string }>;
      // tipo='reembolso' resta (devolvimos efectivo).
      const cobros_reservas = pagos.reduce(
        (acc, p) =>
          acc + (p.tipo === 'reembolso' ? -Number(p.monto) : Number(p.monto)),
        0,
      );

      const clases = (clasesRes.data ?? []) as Array<{ monto: number }>;
      const cobros_clases = clases.reduce(
        (acc, c) => acc + Number(c.monto),
        0,
      );

      const entradas_cobros = cobros_reservas + cobros_ventas + cobros_clases;

      const movs =
        (movRes.data ?? []) as Array<{ tipo: string; monto: number }>;
      let ajustes_positivos = 0;
      let salidas = 0;
      for (const m of movs) {
        const monto = Number(m.monto);
        if (m.tipo === 'ajuste_positivo') {
          ajustes_positivos += monto;
        } else {
          salidas += monto;
        }
      }

      const esperado =
        apertura + entradas_cobros + ajustes_positivos - salidas;

      return {
        apertura,
        cobros_reservas,
        cobros_ventas,
        cobros_clases,
        entradas_cobros,
        ajustes_positivos,
        salidas,
        esperado,
        count_cobros_efectivo: pagos.length + count_ventas + clases.length,
        count_salidas: movs.length,
      };
    },
  });
}
