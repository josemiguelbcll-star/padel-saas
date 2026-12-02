import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { useSession } from '@/features/auth';
import type { TurnoCaja } from '@/types/database';

export const ULTIMO_ARQUEO_QUERY_KEY = ['caja', 'ultimo-arqueo'] as const;

/**
 * Última caja cerrada del club (la más reciente por cerrada_en).
 * Se usa en AbrirCajaDialog para comparar el monto de apertura declarado
 * contra el efectivo contado del último arqueo y avisar si no coincide.
 */
export function useUltimoArqueo(): UseQueryResult<TurnoCaja | null, Error> {
  const { club } = useSession();
  return useQuery<TurnoCaja | null, Error>({
    queryKey: [...ULTIMO_ARQUEO_QUERY_KEY, club?.id],
    enabled: !!club,
    staleTime: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('turnos_caja')
        .select('*')
        .eq('club_id', club!.id)
        .not('cerrada_en', 'is', null)
        .order('cerrada_en', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(mapPostgrestError(error));
      return (data as TurnoCaja | null) ?? null;
    },
  });
}
