import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { diferenciaMinutos } from '@/features/reservas/utils/horaUtils';
import { useClubsPublicos, type ClubPublicoConCanchas } from '@/features/landing/hooks/useClubsPublicos';
import type { SlotDisponible } from '@/features/landing/hooks/useDisponibilidadClub';
import { detectarDeporte, type DeporteId } from '@/lib/deportes';
import { yaPaso } from '../utils';

export interface OpcionCancha {
  cancha_id: number;
  nombre: string;
  duraciones: number[];
}
export interface TurnoLibre {
  /** Tal como la devuelve la base (HH:MM:SS). */
  hora: string;
  canchas: OpcionCancha[];
}
export interface ClubConTurnos {
  club: ClubPublicoConCanchas;
  turnos: TurnoLibre[];
  /** Solo si todas las canchas tienen el mismo precio cargado. */
  precio: number | null;
}

export function agruparTurnos(slots: SlotDisponible[], fecha: string, canchasOk?: Set<number>): TurnoLibre[] {
  const porHora = new Map<string, Map<number, OpcionCancha>>();
  for (const s of slots) {
    if (!s.disponible || yaPaso(fecha, s.hora_inicio)) continue;
    if (canchasOk && !canchasOk.has(s.cancha_id)) continue;
    const canchas = porHora.get(s.hora_inicio) ?? new Map<number, OpcionCancha>();
    const opcion = canchas.get(s.cancha_id) ?? { cancha_id: s.cancha_id, nombre: s.cancha_nombre, duraciones: [] };
    const dur = diferenciaMinutos(s.hora_inicio, s.hora_fin);
    if (!opcion.duraciones.includes(dur)) opcion.duraciones = [...opcion.duraciones, dur].sort((a, b) => a - b);
    canchas.set(s.cancha_id, opcion);
    porHora.set(s.hora_inicio, canchas);
  }
  return [...porHora.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hora, c]) => ({ hora, canchas: [...c.values()] }));
}

export function useTurnosLibres(fecha: string, filtro: { ciudad?: string; deporte: DeporteId }) {
  const { clubs, ciudades, deportesDisponibles, isLoading } = useClubsPublicos();
  const elegidos = useMemo(
    () => clubs.filter((c) =>
      c.deportesDisponibles.includes(filtro.deporte) && (!filtro.ciudad || (c.ciudad ?? '').trim() === filtro.ciudad)),
    [clubs, filtro.ciudad, filtro.deporte],
  );
  const consultas = useQueries({
    queries: elegidos.map((c) => ({
      queryKey: ['disponibilidad-club', c.slug, fecha],
      staleTime: 1000 * 60,
      queryFn: async (): Promise<SlotDisponible[]> => {
        const { data, error } = await supabase.rpc('fn_disponibilidad_publica', { p_club_slug: c.slug, p_fecha: fecha });
        if (error) throw new Error(error.message);
        return (data ?? []) as SlotDisponible[];
      },
    })),
  });

  const resultado: ClubConTurnos[] = elegidos.map((club, i) => {
    const propias = club.canchas.filter((c) => detectarDeporte(c) === filtro.deporte);
    const montos = new Set(propias.map((c) => c.tarifa_monto ?? null));
    const [unico] = montos;
    return {
      club,
      turnos: agruparTurnos(consultas[i]?.data ?? [], fecha, new Set(propias.map((c) => c.id))),
      precio: montos.size === 1 && unico != null ? unico : null,
    };
  });

  return {
    clubes: resultado,
    ciudades,
    deportes: deportesDisponibles,
    isLoading: isLoading || consultas.some((q) => q.isLoading),
    huboError: consultas.some((q) => q.isError),
  };
}
