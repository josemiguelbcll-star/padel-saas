import {
  useMutation,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';

export interface EliminarOCInput {
  compra_id: number;
  motivo: string;
}

export interface EliminarOCResult {
  id: number;
  estado: string;
  monto_total: number | null;
  monto_neto_oc: number;
  motivo: string;
}

/**
 * Elimina físicamente una OC y toda su cadena vía RPC `fn_eliminar_oc`
 * (0221): compra_items, movimientos de stock (revierte el ingreso — el
 * stock es SUM de movimientos), compra_correcciones y, si estaba
 * recibida, el gasto + todas sus cuotas (pagas y pendientes → dejan de
 * contar en caja, CxP y EERR).
 *
 * Admin only (el RPC lo valida). Irreversible — usar solo para OCs
 * cargadas por error (ej. en el club equivocado). Motivo obligatorio.
 */
export function useEliminarOC(): UseMutationResult<
  EliminarOCResult,
  Error,
  EliminarOCInput
> {
  const queryClient = useQueryClient();

  return useMutation<EliminarOCResult, Error, EliminarOCInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_eliminar_oc', {
        p_compra_id: input.compra_id,
        p_motivo: input.motivo,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) {
        throw new Error(
          'La OC se eliminó pero no recibimos confirmación. Refrescá la lista.',
        );
      }
      return data as EliminarOCResult;
    },
    onSuccess: () => {
      // La OC toca compras + stock + finanzas: invalidar todo lo visible.
      void queryClient.invalidateQueries({ queryKey: ['compras'] });
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
      void queryClient.invalidateQueries({ queryKey: ['gastos'] });
      void queryClient.invalidateQueries({ queryKey: ['cxp'] });
      void queryClient.invalidateQueries({ queryKey: ['flujo-caja'] });
      void queryClient.invalidateQueries({ queryKey: ['venta-del-dia'] });
    },
  });
}
