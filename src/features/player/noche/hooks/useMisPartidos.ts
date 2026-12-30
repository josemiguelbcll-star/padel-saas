import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { usePlayerSession } from '../../hooks/usePlayerSession';
import type { MiReservaReal } from '../../hooks/useMyReservas';

export interface JugadorDelTurno {
  nombre: string;
  estado: 'titular' | 'aceptada' | 'pendiente';
  jugador_app_id?: string;
  invitacion_id?: number;
}

export interface MiPartido extends MiReservaReal {
  /** true = la reservé yo; false = me invitaron. */
  es_mia: boolean;
  monto_sena: number;
  metodo_pago: 'transferencia' | 'mercadopago' | null;
  creada_en: string;
  direccion: string;
  cbu_alias: string | null;
  /** null = el deporte no tiene tope de jugadores. */
  cupo: number | null;
  tiene_comprobante: boolean;
  partido_abierto_id: number | null;
  mi_resultado: boolean | null;
  jugadores: JugadorDelTurno[];
  aceptaron: string[];
}

/** Confirmado: lo aprobó el club, se acreditó la seña o lo cargó el club. */
export function estaConfirmado(p: MiPartido): boolean {
  return p.club_confirmada_en !== null || p.mp_estado === 'confirmada' || p.metodo_pago === null;
}

/** Lugares libres contando las invitaciones que todavía no se respondieron. */
export function lugaresLibres(p: MiPartido): number {
  return p.cupo === null ? 0 : Math.max(0, p.cupo - p.jugadores.length);
}

export function useMisPartidos() {
  const { userId } = usePlayerSession();
  const query = useQuery<MiPartido[], Error>({
    // Prefijo 'my-reservas': lo refrescan las mismas invalidaciones de siempre.
    queryKey: ['my-reservas', userId, 'equipo'],
    enabled: !!userId,
    staleTime: 1000 * 30,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('fn_mis_partidos_app');
      if (error) throw new Error(error.message);
      return (data ?? []) as MiPartido[];
    },
  });
  const todos = query.data ?? [];
  return {
    proximos: todos.filter((p) => p.es_futura),
    pasados: todos.filter((p) => !p.es_futura),
    isLoading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  };
}
