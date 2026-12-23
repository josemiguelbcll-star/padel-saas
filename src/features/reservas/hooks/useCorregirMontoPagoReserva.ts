import {
  useMutation,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { RESERVA_PAGOS_QUERY_KEY_BASE } from './useReservaPagos';
import { RESERVAS_QUERY_KEY_BASE } from './useReservasDelDia';

export interface CorregirMontoPagoInput {
  pagoId: number;
  reservaId: number;
  fechaReserva: string;
  montoNuevo: number;
  /**
   * Motivo de la corrección. Obligatorio cuando el cobro ya entró a una
   * caja cerrada (solo admin); opcional en el resto de los casos.
   */
  motivo?: string;
}

/**
 * Corrige el monto de un pago de reserva vía `fn_corregir_monto_pago_reserva`
 * (0216). Al éxito invalida los pagos de la reserva y las reservas del día.
 */
export function useCorregirMontoPagoReserva(): UseMutationResult<
  void,
  Error,
  CorregirMontoPagoInput
> {
  const queryClient = useQueryClient();

  return useMutation<void, Error, CorregirMontoPagoInput>({
    mutationFn: async ({ pagoId, montoNuevo, motivo }) => {
      const { error } = await supabase.rpc('fn_corregir_monto_pago_reserva', {
        p_pago_id: pagoId,
        p_monto_nuevo: montoNuevo,
        p_motivo: motivo ?? null,
      });

      if (error) {
        throw new Error(mapPostgrestError(error));
      }
    },
    onSuccess: (_, { reservaId, fechaReserva }) => {
      void queryClient.invalidateQueries({
        queryKey: [RESERVA_PAGOS_QUERY_KEY_BASE, reservaId],
      });
      void queryClient.invalidateQueries({
        queryKey: [RESERVAS_QUERY_KEY_BASE, fechaReserva],
      });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['cuentas'] });
      void queryClient.invalidateQueries({
        queryKey: ['movimientos-cuenta'],
      });
    },
  });
}
