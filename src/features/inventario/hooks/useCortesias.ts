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

export interface CortesiaItemInput {
  producto_id: number;
  cantidad: number;
}

export interface Cortesia {
  id: number;
  club_id: number;
  fecha: string;
  entregado_por: string;
  observaciones: string | null;
  usuario_id: string | null;
  costo_total: number;
}

export interface CortesiaItem {
  id: number;
  cortesia_id: number;
  producto_id: number;
  producto_nombre: string;
  cantidad: number;
  costo_unitario: number | null;
  subtotal: number;
}

export interface CortesiaConItems extends Cortesia {
  items: CortesiaItem[];
  usuario_nombre?: string | null;
}

const CORTESIAS_QUERY_KEY = ['inventario', 'cortesias'] as const;

/**
 * Historial de cortesías del club con sus items. Más recientes primero.
 */
export function useCortesias(): UseQueryResult<CortesiaConItems[], Error> {
  const { club } = useSession();
  return useQuery<CortesiaConItems[], Error>({
    queryKey: [...CORTESIAS_QUERY_KEY, club?.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('cortesias')
        .select(`
          id, club_id, fecha, entregado_por, observaciones,
          usuario_id, costo_total,
          cortesia_items (
            id, cortesia_id, producto_id, producto_nombre,
            cantidad, costo_unitario, subtotal
          ),
          usuarios:usuario_id ( nombre )
        `)
        .order('fecha', { ascending: false })
        .limit(100);
      if (error) throw new Error(mapPostgrestError(error));
      type RawItem = Omit<CortesiaItem, never>;
      type RawRow = Omit<Cortesia, 'items' | 'usuario_nombre'> & {
        cortesia_items: RawItem[] | null;
        usuarios: { nombre: string | null } | null;
      };
      return ((data ?? []) as unknown as RawRow[]).map((r) => ({
        ...r,
        items: r.cortesia_items ?? [],
        usuario_nombre: r.usuarios?.nombre ?? null,
      }));
    },
    enabled: !!club,
  });
}

interface CortesiaInput {
  items: CortesiaItemInput[];
  entregado_por: string;
  observaciones?: string | null;
  /** Clave única por intento (0204): evita cortesías duplicadas por retry. */
  clave_idempotencia?: string | null;
}

/**
 * Registra una cortesía vía fn_registrar_cortesia (0185): descuenta
 * stock con fuente='cortesia' y guarda el costo snapshot, atómico.
 */
export function useRegistrarCortesia(): UseMutationResult<
  Cortesia,
  Error,
  CortesiaInput
> {
  const queryClient = useQueryClient();
  return useMutation<Cortesia, Error, CortesiaInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_registrar_cortesia', {
        p_items: input.items,
        p_entregado_por: input.entregado_por,
        p_observaciones: input.observaciones ?? null,
        p_clave_idempotencia: input.clave_idempotencia ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('La cortesía se registró pero no recibimos los datos.');
      return data as Cortesia;
    },
    onSuccess: () => {
      // El árbol 'inventario' cubre productos (stock), movimientos y cortesías.
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
    },
  });
}

/**
 * Edita una cortesía vía fn_actualizar_cortesia (0186): restaura el
 * stock de los items viejos y descuenta los nuevos, atómico.
 */
export function useActualizarCortesia(): UseMutationResult<
  Cortesia,
  Error,
  CortesiaInput & { cortesia_id: number }
> {
  const queryClient = useQueryClient();
  return useMutation<Cortesia, Error, CortesiaInput & { cortesia_id: number }>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_actualizar_cortesia', {
        p_cortesia_id: input.cortesia_id,
        p_items: input.items,
        p_entregado_por: input.entregado_por,
        p_observaciones: input.observaciones ?? null,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('La cortesía se actualizó pero no recibimos los datos.');
      return data as Cortesia;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
    },
  });
}

/**
 * Elimina una cortesía vía fn_eliminar_cortesia (0186): borra sus
 * movimientos de stock (restaurando inventario) y el registro.
 */
export function useEliminarCortesia(): UseMutationResult<
  null,
  Error,
  number
> {
  const queryClient = useQueryClient();
  return useMutation<null, Error, number>({
    mutationFn: async (cortesiaId) => {
      const { error } = await supabase.rpc('fn_eliminar_cortesia', {
        p_cortesia_id: cortesiaId,
      });
      if (error) throw new Error(mapPostgrestError(error));
      return null;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['inventario'] });
    },
  });
}
