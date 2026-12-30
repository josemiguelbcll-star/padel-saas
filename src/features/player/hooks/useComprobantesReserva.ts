/**
 * useComprobantesReserva — comprobantes de pago que el jugador sube desde la
 * app (foto/PDF de la seña pagada por fuera del sistema).
 *
 * El archivo va al bucket privado `comprobantes-pagos` bajo
 * `{auth_user_id}/{reserva_id}/{uuid}.{ext}` y la fila en
 * `reserva_comprobantes` vía `fn_registrar_comprobante_reserva` (0222), que
 * además frena el vencimiento de 1 hora.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Capacitor } from '@capacitor/core';
import { supabase } from '@/lib/supabase';
import { BUCKET_COMPROBANTES, firmarComprobantes } from '@/lib/comprobantes';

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
      return firmarComprobantes((data ?? []) as Omit<ComprobanteReserva, 'url'>[]);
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

      const ext = file.name.split('.').pop()?.toLowerCase() || 'jpg';
      const path = `${session.user.id}/${reservaId}/${crypto.randomUUID()}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET_COMPROBANTES)
        .upload(path, file, { contentType: file.type, upsert: false });
      if (uploadError) throw new Error(uploadError.message);

      const { data: row, error: rpcError } = await supabase.rpc('fn_registrar_comprobante_reserva', {
        p_reserva_id: reservaId,
        p_storage_path: path,
        p_mime_type: file.type,
      });
      if (rpcError) {
        // Best-effort cleanup del archivo huérfano.
        await supabase.storage.from(BUCKET_COMPROBANTES).remove([path]);
        throw new Error(rpcError.message);
      }

      // Aviso al club (push/mail). Si falla no se pierde el comprobante.
      const apiUrl = Capacitor.isNativePlatform()
        ? 'https://matchogo.vercel.app/api/notify-club-reserva'
        : '/api/notify-club-reserva';
      void fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ reserva_id: reservaId, evento: 'pre_reserva' }),
      }).catch((err) => console.warn('[useComprobantesReserva] No se pudo avisar al club:', err));

      const [comprobante] = await firmarComprobantes([row as Omit<ComprobanteReserva, 'url'>]);
      return comprobante as ComprobanteReserva;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['comprobantes-reserva', reservaId] });
      void queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
    },
  });

  return { comprobantes: query.data ?? [], isLoading: query.isLoading, subir };
}
