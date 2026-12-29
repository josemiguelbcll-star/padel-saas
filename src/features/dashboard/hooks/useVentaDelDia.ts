import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';

export interface VentaDelDia {
  /** Total cobrado en la jornada de hoy (todos los medios). null mientras carga. */
  ventaDelDia: number | null;
  isLoading: boolean;
  error: Error | null;
}

/**
 * Venta del día = todo lo percibido en la JORNADA de caja de hoy, vía la RPC
 * fn_venta_jornada (0220):
 *
 *  - Los cobros con turno de caja abierto se asignan a la fecha_jornada del
 *    turno (fecha de APERTURA). Una caja que abre a la tarde y cierra a la
 *    madrugada es UNA sola jornada: los cobros después de medianoche cuentan
 *    en el día de apertura, igual que en el arqueo — no se "caen" al día
 *    siguiente.
 *  - Los movimientos sin turno (gastos, retiros, transferencias, cobros con
 *    caja cerrada) caen al día calendario argentino.
 *  - Se excluyen transferencias entre cuentas propias (no son ventas).
 *
 * Una vez cargada, una jornada sin cobros da 0 (no null); null sólo mientras
 * la query está en vuelo.
 */
export function useVentaDelDia(): VentaDelDia {
  const hoy = fechaHoy();
  const q = useQuery<number, Error>({
    queryKey: ['venta-del-dia', hoy],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('fn_venta_jornada', {
        p_fecha: hoy,
      });
      if (error) throw new Error(mapPostgrestError(error));
      return Number(data ?? 0);
    },
  });
  return {
    ventaDelDia: q.data ?? null,
    isLoading: q.isLoading,
    error: q.error,
  };
}
