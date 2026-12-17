import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { useSession } from '@/features/auth';
import type {
  CuentaCorrienteMovimiento,
  CuentaCorrienteSaldo,
} from '@/types/database';

export const CC_MOVIMIENTOS_QUERY_KEY_BASE = 'cuenta_corriente_movimientos';
export const CC_SALDOS_QUERY_KEY_BASE = 'cuenta_corriente_saldos';

function movimientosKey(jugadorId: number) {
  return [CC_MOVIMIENTOS_QUERY_KEY_BASE, jugadorId] as const;
}

/**
 * Historial completo del ledger de CC de un jugador (0210), más nuevo
 * primero. Incluye movimientos anulados (activo=FALSE) para auditoría —
 * la UI los muestra tachados.
 */
export function useCuentaCorrienteMovimientos(
  jugadorId: number | null,
): UseQueryResult<CuentaCorrienteMovimiento[], Error> {
  const { club } = useSession();

  return useQuery<CuentaCorrienteMovimiento[], Error>({
    queryKey:
      jugadorId === null
        ? [CC_MOVIMIENTOS_QUERY_KEY_BASE]
        : movimientosKey(jugadorId),
    queryFn: async () => {
      if (jugadorId === null) return [];
      let query = supabase
        .from('cuenta_corriente_movimientos')
        .select('*')
        .eq('jugador_id', jugadorId)
        .order('fecha_hora', { ascending: false });
      if (club?.id) query = query.eq('club_id', club.id);
      const { data, error } = await query;
      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as CuentaCorrienteMovimiento[];
    },
    enabled: jugadorId !== null,
  });
}

/**
 * Saldos netos de CC de todos los jugadores del club (vista
 * `v_cuenta_corriente_saldos`). La usa JugadoresPage para el badge de
 * deuda sin tener que traer el ledger completo de cada uno.
 */
export function useCuentasCorrientesSaldos(): UseQueryResult<
  CuentaCorrienteSaldo[],
  Error
> {
  const { club } = useSession();

  return useQuery<CuentaCorrienteSaldo[], Error>({
    queryKey: [...CC_SALDOS_QUERY_KEY_BASE, club?.id],
    queryFn: async () => {
      let query = supabase.from('v_cuenta_corriente_saldos').select('*');
      if (club?.id) query = query.eq('club_id', club.id);
      const { data, error } = await query;
      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as CuentaCorrienteSaldo[];
    },
  });
}

export interface CobrarCuentaCorrienteInput {
  jugador_id: number;
  /** null/omitido → cobra el saldo total. */
  monto?: number | null;
  /** Cuenta destino del cobro. Si se omite, la RPC usa la default del medio. */
  cuenta_id?: number | null;
  /** Sólo si no se pasa cuenta_id explícita. */
  medio_pago?: string | null;
  observaciones?: string | null;
}

/**
 * Cobra (total o parcial) la deuda de CC de un jugador — RPC
 * `fn_cobrar_cuenta_corriente` (0210). El pago impacta la cuenta destino
 * (y la caja si es efectivo) y queda en el historial del jugador.
 */
export function useCobrarCuentaCorriente(): UseMutationResult<
  CuentaCorrienteMovimiento,
  Error,
  CobrarCuentaCorrienteInput
> {
  const queryClient = useQueryClient();

  return useMutation<
    CuentaCorrienteMovimiento,
    Error,
    CobrarCuentaCorrienteInput
  >({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc(
        'fn_cobrar_cuenta_corriente',
        {
          p_jugador_id: input.jugador_id,
          p_monto: input.monto ?? null,
          p_cuenta_id: input.cuenta_id ?? null,
          p_medio_pago: input.medio_pago ?? null,
          p_observaciones: input.observaciones ?? null,
        },
      );
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) {
        throw new Error(
          'El cobro se procesó pero no recibimos los datos. Refrescá la página.',
        );
      }
      return data as CuentaCorrienteMovimiento;
    },
    onSuccess: (_, input) => {
      void queryClient.invalidateQueries({
        queryKey: movimientosKey(input.jugador_id),
      });
      void queryClient.invalidateQueries({
        queryKey: [CC_SALDOS_QUERY_KEY_BASE],
      });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['cuentas'] });
    },
  });
}

export interface AnularMovimientoCCInput {
  movimiento_id: number;
  jugador_id: number;
  motivo?: string | null;
}

/**
 * Anula un movimiento del ledger (cargo o pago) — RPC
 * `fn_anular_movimiento_cc` (0210). Cargo → reabre la deuda del turno;
 * pago → mismas reglas de caja cerrada que fn_anular_cobro.
 */
export function useAnularMovimientoCC(): UseMutationResult<
  unknown,
  Error,
  AnularMovimientoCCInput
> {
  const queryClient = useQueryClient();

  return useMutation<unknown, Error, AnularMovimientoCCInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_anular_movimiento_cc', {
        p_movimiento_id: input.movimiento_id,
        p_motivo: input.motivo ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      return data;
    },
    onSuccess: (_, input) => {
      void queryClient.invalidateQueries({
        queryKey: movimientosKey(input.jugador_id),
      });
      void queryClient.invalidateQueries({
        queryKey: [CC_SALDOS_QUERY_KEY_BASE],
      });
      // Si el cargo anulado reabrió deuda del turno, refrescar sus pagos.
      void queryClient.invalidateQueries({
        queryKey: ['reserva_pagos'],
      });
      void queryClient.invalidateQueries({ queryKey: ['reservas'] });
      void queryClient.invalidateQueries({ queryKey: ['caja'] });
      void queryClient.invalidateQueries({ queryKey: ['cuentas'] });
    },
  });
}
