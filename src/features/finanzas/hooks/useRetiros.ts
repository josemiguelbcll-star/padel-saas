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

export interface Retiro {
  id: number;
  club_id: number;
  fecha: string;
  monto: number;
  motivo: string;
  observaciones: string | null;
  cuenta_id: number | null;
  activo: boolean;
  usuario_id: string;
  fecha_alta: string;
}

export interface RetiroConDetalles extends Retiro {
  cuenta_nombre: string | null;
  usuario_nombre: string | null;
}

const RETIROS_QUERY_KEY = ['finanzas', 'retiros'] as const;

/**
 * Lista los retiros del dueño del club (activos e históricos), más
 * recientes primero. La anulación es lógica (activo=false).
 */
export function useRetiros(): UseQueryResult<RetiroConDetalles[], Error> {
  const { club } = useSession();
  return useQuery<RetiroConDetalles[], Error>({
    queryKey: [...RETIROS_QUERY_KEY, club?.id],
    enabled: !!club,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('retiros')
        .select(`
          id, club_id, fecha, monto, motivo, observaciones,
          cuenta_id, activo, usuario_id, fecha_alta,
          cuentas:cuenta_id ( nombre ),
          usuarios:usuario_id ( nombre )
        `)
        .order('fecha', { ascending: false })
        .order('id', { ascending: false })
        .limit(100);
      if (error) throw new Error(mapPostgrestError(error));
      type RawRow = Omit<Retiro, 'cuenta_nombre' | 'usuario_nombre'> & {
        cuentas: { nombre: string | null } | null;
        usuarios: { nombre: string | null } | null;
      };
      return ((data ?? []) as unknown as RawRow[]).map((r) => ({
        ...r,
        cuenta_nombre: r.cuentas?.nombre ?? null,
        usuario_nombre: r.usuarios?.nombre ?? null,
      }));
    },
  });
}

export interface RegistrarRetiroInput {
  monto: number;
  motivo: string;
  fecha?: string | null;
  cuenta_id?: number | null;
  observaciones?: string | null;
}

/** Registra un retiro del dueño vía fn_registrar_retiro (0187). */
export function useRegistrarRetiro(): UseMutationResult<
  Retiro,
  Error,
  RegistrarRetiroInput
> {
  const queryClient = useQueryClient();
  return useMutation<Retiro, Error, RegistrarRetiroInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_registrar_retiro', {
        p_monto: input.monto,
        p_motivo: input.motivo,
        p_fecha: input.fecha ?? null,
        p_cuenta_id: input.cuenta_id ?? null,
        p_observaciones: input.observaciones ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('El retiro se registró pero no recibimos los datos.');
      return data as Retiro;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: RETIROS_QUERY_KEY });
      // El retiro cambia el EERR → refrescar resumen financiero.
      void queryClient.invalidateQueries({ queryKey: ['resumen_financiero'] });
    },
  });
}

/** Anula un retiro vía fn_anular_retiro (0187) — deja de restar en el EERR. */
export function useAnularRetiro(): UseMutationResult<null, Error, number> {
  const queryClient = useQueryClient();
  return useMutation<null, Error, number>({
    mutationFn: async (retiroId) => {
      const { error } = await supabase.rpc('fn_anular_retiro', {
        p_retiro_id: retiroId,
      });
      if (error) throw new Error(mapPostgrestError(error));
      return null;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: RETIROS_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['resumen_financiero'] });
    },
  });
}

