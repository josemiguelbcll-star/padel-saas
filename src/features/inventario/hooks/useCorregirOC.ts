import {
  useMutation,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import type { Compra } from '@/types/database';
import type { RecibirOCItemInput } from './useRecibirOC';
import { GASTOS_QUERY_KEY } from '@/features/finanzas/hooks/useGastos';
import { CXP_QUERY_KEY } from '@/features/finanzas/hooks/useCuentasPorPagar';

export interface CorregirOCInput {
  compra_id: number;
  items: RecibirOCItemInput[];
  motivo?: string | null;
}

/**
 * Corrige los ítems de una OC ya recepcionada via RPC
 * `fn_corregir_oc_recepcionada` (0208). Reemplaza compra_items,
 * movimientos_stock y productos.costo, recalcula el gasto y redistribuye
 * las cuotas no pagadas. Guardas del lado servidor: admin, sin cuotas
 * pagadas, stock no negativo.
 *
 * Al éxito invalida compras, inventario (stock/costos), gastos, CxP y
 * finanzas.
 */
export function useCorregirOC(): UseMutationResult<
  Compra,
  Error,
  CorregirOCInput
> {
  const queryClient = useQueryClient();

  return useMutation<Compra, Error, CorregirOCInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_corregir_oc_recepcionada', {
        p_compra_id: input.compra_id,
        p_items_recepcion: input.items,
        p_motivo: input.motivo ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) {
        throw new Error(
          'La corrección se procesó pero no recibimos los datos. Refrescá la lista.',
        );
      }
      return data as Compra;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['compras'] });
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
      void queryClient.invalidateQueries({ queryKey: GASTOS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: CXP_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['finanzas'] });
    },
  });
}
