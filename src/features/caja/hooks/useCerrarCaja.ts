import {
  useMutation,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import type { TurnoCaja } from '@/types/database';
import { CAJA_ABIERTA_QUERY_KEY } from './useCajaAbierta';
import { CAJA_RESUMEN_QUERY_KEY } from './useResumenCajaAbierta';
import { CAJA_MOVIMIENTOS_QUERY_KEY } from './useMovimientosCaja';

export interface CerrarCajaInput {
  turnoCajaId: number;
  efectivoContado: number;
  observaciones?: string;
  /** Sobrante: 'dejar_en_caja' | 'retirado'. */
  diferenciaAccion?: 'dejar_en_caja' | 'retirado' | null;
  /** Sobrante retirado → cuenta destino. Faltante → cuenta a la que fue la plata (0187). */
  diferenciaCuentaId?: number | null;
  /** Motivo de la diferencia (obligatorio si hay sobrante o faltante). */
  diferenciaMotivo?: string | null;
  /** 0190: qué pasa con el efectivo contado — 'pasa' | 'retiro' | 'deposito'. */
  contadoAccion?: 'pasa' | 'retiro' | 'deposito' | null;
  /** 0190: monto que sale del cajón (default = todo el contado). */
  contadoMonto?: number | null;
  /** 0190: cuenta destino cuando contadoAccion='deposito'. */
  contadoCuentaId?: number | null;
}

/**
 * Cierra la caja abierta con arqueo. Invoca `fn_cerrar_caja` (0183),
 * que server-side calcula el esperado (apertura + entradas efectivo +
 * ajustes − salidas) y guarda diferencia = contado − esperado.
 *
 * Si la diferencia no es cero, la RPC exige motivo y asienta la plata:
 *   - Sobrante → OTRO INGRESO "Sobrante de arqueo" (unidad Financiero,
 *     suma al EERR y al saldo de la cuenta elegida).
 *   - Faltante → ajuste_negativo en la cuenta caja física (solo flujo
 *     de caja, no toca el EERR).
 *
 * Errores posibles:
 *   - 'Esta caja ya está cerrada.'
 *   - 'No tenés permisos para cerrar la caja.'
 *   - 'El efectivo contado es obligatorio y no puede ser negativo.'
 *   - 'Caja no encontrada.'
 *   - Errores de diferencia sin motivo/acción/cuenta (0183).
 *
 * Al éxito invalida las queries de caja abierta + resumen + movimientos
 * para que el panel vuelva al estado "sin caja abierta".
 */
export function useCerrarCaja(): UseMutationResult<
  TurnoCaja,
  Error,
  CerrarCajaInput
> {
  const queryClient = useQueryClient();
  return useMutation<TurnoCaja, Error, CerrarCajaInput>({
    mutationFn: async ({
      turnoCajaId,
      efectivoContado,
      observaciones,
      diferenciaAccion,
      diferenciaCuentaId,
      diferenciaMotivo,
      contadoAccion,
      contadoMonto,
      contadoCuentaId,
    }) => {
      const { data, error } = await supabase.rpc('fn_cerrar_caja', {
        p_turno_caja_id: turnoCajaId,
        p_efectivo_contado: efectivoContado,
        p_observaciones: observaciones ?? null,
        p_diferencia_accion: diferenciaAccion ?? null,
        p_diferencia_cuenta_id: diferenciaCuentaId ?? null,
        p_diferencia_motivo: diferenciaMotivo ?? null,
        p_contado_accion: contadoAccion ?? null,
        p_contado_monto: contadoMonto ?? null,
        p_contado_cuenta_id: contadoCuentaId ?? null,
      });

      if (error) throw new Error(mapPostgrestError(error));
      if (!data) {
        throw new Error('La función respondió sin datos. Refrescá el panel.');
      }
      return data as TurnoCaja;
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: CAJA_ABIERTA_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: CAJA_RESUMEN_QUERY_KEY(variables.turnoCajaId),
      });
      void queryClient.invalidateQueries({
        queryKey: CAJA_MOVIMIENTOS_QUERY_KEY(variables.turnoCajaId),
      });
      // La diferencia puede crear un otro_ingreso / ajuste de cuenta:
      // refrescar saldos y movimientos de cuentas.
      void queryClient.invalidateQueries({ queryKey: ['cuentas'] });
      void queryClient.invalidateQueries({ queryKey: ['movimientos-cuentas'] });
      void queryClient.invalidateQueries({ queryKey: ['otros-ingresos'] });
    },
  });
}
