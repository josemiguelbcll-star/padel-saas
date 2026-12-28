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
  CategoriaJugador,
  FormatoTorneo,
  ModoParejasTorneo,
  Torneo,
  TorneoInscripto,
  TorneoPartido,
  TorneoSet,
} from '@/types/database';

export const TORNEOS_QUERY_KEY = 'torneos';

function torneoDetailKey(id: number | undefined) {
  return [TORNEOS_QUERY_KEY, 'detalle', id] as const;
}

// ============================================================================
// Consultas
// ============================================================================

export function useTorneos(): UseQueryResult<Torneo[], Error> {
  const { club } = useSession();

  return useQuery<Torneo[], Error>({
    queryKey: [...TORNEOS_QUERY_KEY, 'lista', club?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('torneos')
        .select('*')
        .eq('club_id', club!.id)
        .order('created_at', { ascending: false });
      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as Torneo[];
    },
    enabled: !!club?.id,
    staleTime: 15_000,
  });
}

export interface TorneoDetalle {
  torneo: Torneo;
  inscriptos: TorneoInscripto[];
  partidos: TorneoPartido[];
}

export function useTorneo(
  id: number | undefined,
): UseQueryResult<TorneoDetalle, Error> {
  return useQuery<TorneoDetalle, Error>({
    queryKey: torneoDetailKey(id),
    queryFn: async () => {
      const [torneoRes, inscRes, partRes] = await Promise.all([
        supabase.from('torneos').select('*').eq('id', id!).single(),
        supabase
          .from('torneo_inscriptos')
          .select('*')
          .eq('torneo_id', id!)
          .order('created_at', { ascending: true }),
        supabase
          .from('torneo_partidos')
          .select('*')
          .eq('torneo_id', id!)
          .order('fase', { ascending: false })
          .order('ronda', { ascending: true })
          .order('numero', { ascending: true }),
      ]);
      if (torneoRes.error) throw new Error(mapPostgrestError(torneoRes.error));
      if (inscRes.error) throw new Error(mapPostgrestError(inscRes.error));
      if (partRes.error) throw new Error(mapPostgrestError(partRes.error));
      return {
        torneo: torneoRes.data as Torneo,
        inscriptos: (inscRes.data ?? []) as TorneoInscripto[],
        partidos: (partRes.data ?? []) as TorneoPartido[],
      };
    },
    enabled: id != null,
    staleTime: 10_000,
  });
}

// ============================================================================
// Torneo (cabecera)
// ============================================================================

export interface TorneoInput {
  nombre: string;
  descripcion?: string | null;
  formato: FormatoTorneo;
  modo_parejas: ModoParejasTorneo;
  /** Categorías habilitadas; [] = todas. */
  categorias?: CategoriaJugador[];
  fecha_inicio?: string | null;
  fecha_fin?: string | null;
  premio_texto?: string | null;
}

export function useCrearTorneo(): UseMutationResult<Torneo, Error, TorneoInput> {
  const queryClient = useQueryClient();
  const { club } = useSession();

  return useMutation<Torneo, Error, TorneoInput>({
    mutationFn: async (input) => {
      if (!club) throw new Error('No hay club activo.');
      const { data, error } = await supabase
        .from('torneos')
        .insert({
          club_id: club.id,
          nombre: input.nombre.trim(),
          descripcion: input.descripcion?.trim() || null,
          formato: input.formato,
          modo_parejas: input.modo_parejas,
          categorias: input.categorias ?? [],
          fecha_inicio: input.fecha_inicio || null,
          fecha_fin: input.fecha_fin || null,
          premio_texto: input.premio_texto?.trim() || null,
          estado: 'inscripciones',
        })
        .select()
        .single();
      if (error) throw new Error(mapPostgrestError(error));
      return data as Torneo;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [TORNEOS_QUERY_KEY] });
    },
  });
}

export function useUpdateTorneo(): UseMutationResult<
  Torneo,
  Error,
  { id: number; changes: Partial<TorneoInput> & { estado?: Torneo['estado'] } }
> {
  const queryClient = useQueryClient();

  return useMutation<
    Torneo,
    Error,
    { id: number; changes: Partial<TorneoInput> & { estado?: Torneo['estado'] } }
  >({
    mutationFn: async ({ id, changes }) => {
      const { data, error } = await supabase
        .from('torneos')
        .update({ ...changes, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select()
        .single();
      if (error) throw new Error(mapPostgrestError(error));
      return data as Torneo;
    },
    onSuccess: (_, vars) => {
      void queryClient.invalidateQueries({ queryKey: [TORNEOS_QUERY_KEY] });
      void queryClient.invalidateQueries({ queryKey: torneoDetailKey(vars.id) });
    },
  });
}

export function useEliminarTorneo(): UseMutationResult<void, Error, number> {
  const queryClient = useQueryClient();

  return useMutation<void, Error, number>({
    mutationFn: async (id) => {
      const { error } = await supabase.from('torneos').delete().eq('id', id);
      if (error) throw new Error(mapPostgrestError(error));
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [TORNEOS_QUERY_KEY] });
    },
  });
}

// ============================================================================
// Inscripciones
// ============================================================================

export interface InscriptoInput {
  jugador_id?: number | null;
  jugador2_id?: number | null;
  /** Nombre(s) libre(s) cuando no hay ficha. */
  nombre_libre?: string;
  nombre2_libre?: string;
  telefono?: string | null;
  categoria?: CategoriaJugador | null;
}

/**
 * Da de alta una unidad de juego vía fn_torneo_inscribir: el RPC resuelve
 * el snapshot desde la ficha, aplica las validaciones anti-duplicado
 * (trigger trg_torneo_insc_validar) y la categoría por defecto de la
 * pareja (la peor de los dos).
 */
export function useAgregarInscripto(): UseMutationResult<
  TorneoInscripto,
  Error,
  { torneo_id: number } & InscriptoInput
> {
  const queryClient = useQueryClient();

  return useMutation<
    TorneoInscripto,
    Error,
    { torneo_id: number } & InscriptoInput
  >({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_torneo_inscribir', {
        p_torneo_id: input.torneo_id,
        p_jugador_id: input.jugador_id ?? null,
        p_jugador2_id: input.jugador2_id ?? null,
        p_nombre: input.nombre_libre?.trim() || null,
        p_nombre2: input.nombre2_libre?.trim() || null,
        p_telefono: input.telefono?.trim() || null,
        p_categoria: input.categoria ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      return data as TorneoInscripto;
    },
    onSuccess: (_, vars) => {
      void queryClient.invalidateQueries({ queryKey: torneoDetailKey(vars.torneo_id) });
    },
  });
}

export function useBajaInscripto(): UseMutationResult<
  void,
  Error,
  { torneo_id: number; inscripto_id: number }
> {
  const queryClient = useQueryClient();

  return useMutation<
    void,
    Error,
    { torneo_id: number; inscripto_id: number }
  >({
    mutationFn: async ({ inscripto_id }) => {
      const { error } = await supabase
        .from('torneo_inscriptos')
        .update({ estado: 'baja' })
        .eq('id', inscripto_id);
      if (error) throw new Error(mapPostgrestError(error));
    },
    onSuccess: (_, vars) => {
      void queryClient.invalidateQueries({ queryKey: torneoDetailKey(vars.torneo_id) });
    },
  });
}

// ============================================================================
// RPCs del torneo
// ============================================================================

function useTorneoRpc<TArgs, TResult>(
  fn: string,
  invalidateId?: (args: TArgs) => number | undefined,
): UseMutationResult<TResult, Error, TArgs> {
  const queryClient = useQueryClient();
  return useMutation<TResult, Error, TArgs>({
    mutationFn: async (args) => {
      // `torneo_id` es solo para invalidación del cache; no va al RPC.
      const { torneo_id: _torneoId, ...rpcArgs } = args as Record<string, unknown>;
      const { data, error } = await supabase.rpc(fn, rpcArgs);
      if (error) throw new Error(mapPostgrestError(error));
      return data as TResult;
    },
    onSuccess: (_, args) => {
      void queryClient.invalidateQueries({ queryKey: [TORNEOS_QUERY_KEY] });
      const id = invalidateId?.(args);
      if (id != null) {
        void queryClient.invalidateQueries({ queryKey: torneoDetailKey(id) });
      }
    },
  });
}

export const useGenerarCruces = () =>
  useTorneoRpc<{ p_torneo_id: number }, null>(
    'fn_torneo_generar_cruces',
    (a) => a.p_torneo_id,
  );

export const useGenerarMataMata = () =>
  useTorneoRpc<{ p_torneo_id: number }, null>(
    'fn_torneo_generar_mata_mata',
    (a) => a.p_torneo_id,
  );

export interface ProgramarPartidoArgs {
  p_partido_id: number;
  p_cancha_id?: number | null;
  p_fecha?: string | null;
  p_hora_inicio?: string | null;
  p_hora_fin?: string | null;
}

export const useProgramarPartido = () =>
  useTorneoRpc<ProgramarPartidoArgs & { torneo_id: number }, TorneoPartido>(
    'fn_torneo_programar_partido',
    (a) => a.torneo_id,
  );

export interface CargarResultadoArgs {
  torneo_id: number;
  p_partido_id: number;
  p_sets?: TorneoSet[] | null;
  p_ganador_inscripto_id?: number | null;
  p_walkover?: boolean;
}

export const useCargarResultado = () =>
  useTorneoRpc<CargarResultadoArgs, TorneoPartido>(
    'fn_torneo_cargar_resultado',
    (a) => a.torneo_id,
  );
