import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Capacitor } from '@capacitor/core';
import { supabase } from '@/lib/supabase';

export interface ReservaAppConfirmada {
  reserva_id:      number;
  cancha_nombre:   string;
  club_nombre:     string;
  fecha:           string;
  hora_inicio:     string;
  hora_fin:        string;
  duracion_min:    number;
  monto_total:     number;
  monto_sena:      number;
  cbu_alias:       string | null;
  nombre_banco:    string | null;
  club_instagram:  string | null;
  /** true = el club no pide seña y el turno ya quedó confirmado. */
  confirmada?:     boolean;
  /** Hasta cuándo se guarda la cancha esperando la seña. */
  vence_en?:       string | null;
}

export function useReservarDesdeApp() {
  const queryClient = useQueryClient();

  const mutation = useMutation({
    mutationFn: async (params: {
      cancha_id:    number;
      fecha:        string;
      hora_inicio:  string;
      duracion_min: number;
      metodo_pago:  'transferencia' | 'mercadopago';
    }): Promise<ReservaAppConfirmada> => {
      const { data, error: rpcError } = await supabase.rpc('fn_reservar_desde_app', {
        p_cancha_id:    params.cancha_id,
        p_fecha:        params.fecha,
        p_hora_inicio:  params.hora_inicio,
        p_duracion_min: params.duracion_min,
        p_metodo_pago:  params.metodo_pago,
      });
      if (rpcError) throw new Error(rpcError.message);
      return data as ReservaAppConfirmada;
    },
    onSuccess: () => {
      // Invalida reservas del jugador y disponibilidad del club/bulk
      void queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
      void queryClient.invalidateQueries({ queryKey: ['disponibilidad-club'] });
      void queryClient.invalidateQueries({ queryKey: ['disponibilidad-bulk'] });
    },
  });

  /**
   * Voucher por email al jugador apenas reserva (pre-reserva). El
   * endpoint es fire-and-forget: si Resend no está configurado o el
   * jugador no tiene email, no rompe el flujo de reserva.
   */
  function dispararEmailReserva(reservaId: number): void {
    const isNative = Capacitor.isNativePlatform();
    const apiUrl = isNative
      ? 'https://matchogo.vercel.app/api/send-booking-email'
      : '/api/send-booking-email';
    void fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reserva_id: reservaId }),
    }).catch((err) => {
      console.warn('[useReservarDesdeApp] No se pudo solicitar el email:', err);
    });
  }

  const reservar = async (params: {
    cancha_id:    number;
    fecha:        string;
    hora_inicio:  string;
    duracion_min: number;
    metodo_pago:  'transferencia' | 'mercadopago';
  }): Promise<ReservaAppConfirmada | null> => {
    try {
      const res = await mutation.mutateAsync(params);
      if (res?.reserva_id) dispararEmailReserva(res.reserva_id);
      return res;
    } catch {
      return null;
    }
  };

  const error = mutation.error instanceof Error ? mutation.error.message : null;

  return {
    reservar,
    isLoading: mutation.isPending,
    error,
    clearError: () => mutation.reset(),
  };
}
