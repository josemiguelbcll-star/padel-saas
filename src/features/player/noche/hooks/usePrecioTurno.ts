import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';

export interface PrecioTurno {
  total: number;
  sena: number;
}

/** Precio y seña con la regla de la base. null = sin tarifa para ese turno. */
export function usePrecioTurno(canchaId: number | null, fecha: string, hora: string, duracion: number | null) {
  return useQuery<PrecioTurno | null, Error>({
    queryKey: ['precio-turno', canchaId, fecha, hora, duracion],
    enabled: canchaId !== null && duracion !== null && !!hora,
    staleTime: 1000 * 60,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('fn_precio_turno_app', {
        p_cancha_id: canchaId, p_fecha: fecha, p_hora_inicio: hora, p_duracion_min: duracion,
      });
      if (error) throw new Error(error.message);
      const p = data as { total: number | string; sena: number | string } | null;
      return p ? { total: Number(p.total), sena: Number(p.sena) } : null;
    },
  });
}
