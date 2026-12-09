/**
 * useComprobantesReserva — comprobantes de pago que el jugador sube desde la
 * app (foto/PDF de la seña pagada por fuera del sistema).
 *
 * El archivo va al bucket público `comprobantes-pagos` bajo
 * `{auth_user_id}/{reserva_id}/{uuid}.{ext}` y la fila en
 * `reserva_comprobantes` (RLS: solo el dueño y el staff del club).
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';

const BUCKET = 'comprobantes-pagos';
const MAX_BYTES = 8 * 1024 * 1024;
const MIME_OK = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf',
]);

export interface ComprobanteReserva {
  id: number;
  reserva_id: number;
  storage_path: string;
  mime_type: string | null;
  creado_en: string;
  url: string;
}

export function useComprobantesReserva(reservaId: number | null) {
  const queryClient = useQueryClient();

  const query = useQuery<ComprobanteReserva[], Error>({
    queryKey: ['comprobantes-reserva', reservaId],
    enabled: reservaId != null,
    staleTime: 1000 * 30,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('reserva_comprobantes')
        .select('id, reserva_id, storage_path, mime_type, creado_en')
        .eq('reserva_id', reservaId!)
        .order('creado_en', { ascending: true });
      if (error) throw new Error(error.message);
      return ((data ?? []) as Omit<ComprobanteReserva, 'url'>[]).map((c) => ({
        ...c,
        url: supabase.storage.from(BUCKET).getPublicUrl(c.storage_path).data.publicUrl,
      }));
    },
  });

  const subir = useMutation<ComprobanteReserva, Error, File>({
    mutationFn: async (file) => {
      if (!reservaId) throw new Error('Reserva inválida.');
      if (!MIME_OK.has(file.type)) {
        throw new Error('Formato no válido. Usá JPG, PNG, WebP o PDF.');
      }
      if (file.size > MAX_BYTES) {
        throw new Error('El archivo supera el máximo de 8 MB.');
      }

      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) throw new Error('Tu sesión venció. Volvé a iniciar sesión.');

      // jugadores_app del usuario autenticado (necesario para la FK/RLS).
      const { data: jugadorApp, error: jaError } = await supabase
        .from('jugadores_app')
        .select('id, club_id')
        .eq('auth_user_id', session.user.id)
        .maybeSingle();
      if (jaError) throw new Error(jaError.message);
      if (!jugadorApp) throw new Error('No encontramos tu perfil de jugador.');

      // club_id de la reserva (lo valida también el RLS del INSERT).
      const { data: reserva, error: rError } = await supabase
        .from('reservas')
        .select('club_id')
        .eq('id', reservaId)
        .maybeSingle();
      if (rError) throw new Error(rError.message);
      if (!reserva) throw new Error('Reserva no encontrada.');

      const ext = file.name.split('.').pop()?.toLowerCase() || 'jpg';
      const path = `${session.user.id}/${reservaId}/${crypto.randomUUID()}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(path, file, { contentType: file.type, upsert: false });
      if (uploadError) throw new Error(uploadError.message);

      const { data: row, error: insError } = await supabase
        .from('reserva_comprobantes')
        .insert({
          club_id: reserva.club_id,
          reserva_id: reservaId,
          jugador_app_id: jugadorApp.id,
          storage_path: path,
          mime_type: file.type,
        })
        .select('id, reserva_id, storage_path, mime_type, creado_en')
        .single();

      if (insError) {
        // Best-effort cleanup del archivo huérfano.
        await supabase.storage.from(BUCKET).remove([path]);
        throw new Error(insError.message);
      }

      return {
        ...row,
        url: supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl,
      } as ComprobanteReserva;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['comprobantes-reserva', reservaId] });
    },
  });

  return { comprobantes: query.data ?? [], isLoading: query.isLoading, subir };
}
