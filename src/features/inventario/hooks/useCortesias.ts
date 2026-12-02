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

/**
 * Registra una cortesía vía fn_registrar_cortesia (0185): descuenta
 * stock con fuente='cortesia' y guarda el costo snapshot, atómico.
 */
export function useRegistrarCortesia(): UseMutationResult<
  Cortesia,
  Error,
  { items: CortesiaItemInput[]; entregado_por: string; observaciones?: string | null }
> {
  const queryClient = useQueryClient();
  return useMutation<
    Cortesia,
    Error,
    { items: CortesiaItemInput[]; entregado_por: string; observaciones?: string | null }
  >({
    mutationFn: async (input) => {
      const { data, error } = await supabase.rpc('fn_registrar_cortesia', {
        p_items: input.items,
        p_entregado_por: input.entregado_por,
        p_observaciones: input.observaciones ?? null,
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
