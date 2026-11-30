import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { mapPostgrestError } from '@/lib/dbErrors';
import { supabase } from '@/lib/supabase';
import { useSession } from '@/features/auth';

export type TipoAnulacion =
  | 'venta_anulada'
  | 'venta_correccion'
  | 'cobro_turno'
  | 'cobro_clase'
  | 'gasto'
  | 'pago_cuota';

export interface AnulacionItem {
  id: string;
  club_id: number;
  fecha_hora: string;
  tipo: TipoAnulacion;
  referencia: string;
  detalle: string | null;
  monto: number;
  medio_pago: string | null;
  motivo: string | null;
  usuario_id: string | null;
  usuario_nombre: string;
  usuario_rol: string | null;
}

export interface UseAnulacionesListArgs {
  desde?: string;
  hasta?: string;
  tipo?: TipoAnulacion | 'todos';
}

export const ANULACIONES_QUERY_KEY = ['anulaciones_registro'] as const;

/**
 * Libro de seguimiento de TODO lo anulado/corregido (vista
 * `v_anulaciones`, migración 0180): ventas, cobros de turno y clase,
 * gastos y pagos de cuota. Solo lectura/auditoría — NO alimenta
 * ingresos ni saldos.
 */
export function useAnulacionesList({
  desde,
  hasta,
  tipo,
}: UseAnulacionesListArgs): UseQueryResult<AnulacionItem[], Error> {
  const { club } = useSession();

  return useQuery<AnulacionItem[], Error>({
    queryKey: [...ANULACIONES_QUERY_KEY, club?.id, desde, hasta, tipo],
    enabled: Boolean(club?.id),
    queryFn: async () => {
      if (!club?.id) return [];

      let query = supabase
        .from('v_anulaciones')
        .select('*')
        .eq('club_id', club.id);
      if (desde) query = query.gte('fecha_hora', `${desde}T00:00:00.000-03:00`);
      if (hasta) query = query.lte('fecha_hora', `${hasta}T23:59:59.999-03:00`);
      if (tipo && tipo !== 'todos') query = query.eq('tipo', tipo);

      const { data, error } = await query.order('fecha_hora', { ascending: false });
      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as unknown as AnulacionItem[];
    },
  });
}
