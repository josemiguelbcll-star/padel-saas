import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Capacitor } from '@capacitor/core';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import type { Reserva } from '@/types/database';
import { useSession } from '@/features/auth/useSession';
import { RESERVAS_QUERY_KEY_BASE } from './useReservasDelDia';

export const RESERVAS_MATCHGO_QUERY_KEY = 'reservas-matchgo' as const;
export const RESERVAS_MATCHGO_COUNT_KEY = 'reservas-matchgo-count' as const;
export const RESERVA_COMPROBANTES_KEY = 'reserva-comprobantes' as const;

export interface ReservaComprobante {
  id: number;
  reserva_id: number;
  jugador_app_id: string | null;
  storage_path: string;
  mime_type: string | null;
  creado_en: string;
  /** URL pública del archivo en el bucket `comprobantes-pagos`. */
  url: string;
}

/** URL pública de un comprobante a partir de su path interno. */
export function comprobanteUrl(storagePath: string): string {
  const { data } = supabase.storage
    .from('comprobantes-pagos')
    .getPublicUrl(storagePath);
  return data.publicUrl;
}

/**
 * Cantidad de reservas MatchGo pendientes de aprobación del club. La usa el
 * badge rojo del menú lateral. `enabled=false` la apaga donde no se muestra.
 */
export function useReservasMatchgoPendientesCount(enabled = true): number {
  const { club } = useSession();
  const query = useQuery<number, Error>({
    // `enabled` va en la key: sin esto, todas las instancias del hook
    // comparten el mismo cache y el badge se "contagia" a otros items.
    queryKey: [RESERVAS_MATCHGO_COUNT_KEY, club?.id, enabled],
    enabled: enabled && !!club?.id,
    staleTime: 1000 * 20,
    queryFn: async () => {
      const { count, error } = await supabase
        .from('reservas')
        .select('id', { count: 'exact', head: true })
        .eq('club_id', club!.id)
        .not('metodo_pago_pre_reserva', 'is', null)
        .is('club_confirmada_en', null)
        .neq('estado', 'cancelada');
      if (error) throw new Error(mapPostgrestError(error));
      return count ?? 0;
    },
  });
  // Las instancias con enabled=false no deben mostrar el contador cacheado.
  return enabled ? (query.data ?? 0) : 0;
}

/**
 * Suscripción realtime: cuando cambia una reserva del club (nueva pre-reserva,
 * confirmación, cancelación) se refrescan la lista MatchGo y el contador del
 * badge sin esperar al staleTime.
 */
export function useReservasMatchgoRealtime(): void {
  const queryClient = useQueryClient();
  const { club } = useSession();
  const clubId = club?.id;

  useEffect(() => {
    if (!clubId) return;
    const channel = supabase
      .channel(`realtime:club_${clubId}_reservas_matchgo`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'reservas',
          filter: `club_id=eq.${clubId}`,
        },
        () => {
          void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_QUERY_KEY] });
          void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_COUNT_KEY] });
        },
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [clubId, queryClient]);
}

/** Comprobantes de pago de un conjunto de reservas (los que ve el club). */
export function useComprobantesMatchgo(reservaIds: number[]) {
  const { club } = useSession();
  const idsKey = reservaIds.slice().sort((a, b) => a - b).join(',');
  return useQuery<ReservaComprobante[], Error>({
    queryKey: [RESERVA_COMPROBANTES_KEY, club?.id, idsKey],
    enabled: !!club?.id && reservaIds.length > 0,
    staleTime: 1000 * 30,
    queryFn: async () => {
      // Purga oportunista: borra comprobantes con más de 24 hs (migración 0201).
      // Es idempotente y no bloquea la consulta si falla.
      void supabase.rpc('fn_purgar_comprobantes_expirados').then(() => {});
      const { data, error } = await supabase
        .from('reserva_comprobantes')
        .select('id, reserva_id, jugador_app_id, storage_path, mime_type, creado_en')
        .in('reserva_id', reservaIds)
        .order('creado_en', { ascending: true });
      if (error) throw new Error(mapPostgrestError(error));
      return ((data ?? []) as Omit<ReservaComprobante, 'url'>[]).map((c) => ({
        ...c,
        url: comprobanteUrl(c.storage_path),
      }));
    },
  });
}

/**
 * Reserva originada en la app del jugador (MatchGo). Se reconoce porque
 * fue creada por `fn_reservar_desde_app`: tiene `jugador_app_id` y/o
 * `metodo_pago_pre_reserva` cargados.
 */
export interface ReservaMatchgo extends Reserva {
  cancha: { nombre: string } | null;
  jugador: { nombre: string; telefono: string | null } | null;
  jugador_app: {
    nombre_display: string;
    alias: string | null;
    telefono: string | null;
    foto_url: string | null;
  } | null;
}

/** Nombre a mostrar: prioriza la identidad de la app, luego la ficha del club. */
export function nombreReservaMatchgo(r: ReservaMatchgo): string {
  return (
    r.jugador_app?.nombre_display ??
    r.jugador_app?.alias ??
    r.jugador?.nombre ??
    'Jugador MatchGo'
  );
}

/** Teléfono de contacto del jugador (app primero, ficha del club después). */
export function telefonoReservaMatchgo(r: ReservaMatchgo): string | null {
  return r.jugador_app?.telefono ?? r.jugador?.telefono ?? null;
}

/**
 * Reserva MatchGo pendiente de aprobación del club: fue creada desde la app
 * con seña (transferencia o MP) y todavía no tiene `club_confirmada_en`.
 */
export function esPendienteAprobacion(r: ReservaMatchgo): boolean {
  return (
    r.metodo_pago_pre_reserva != null &&
    r.club_confirmada_en == null &&
    r.estado !== 'cancelada'
  );
}

/**
 * La reserva se puede confirmar desde el club sin error del backend
 * (misma regla que `fn_confirmar_reserva_club`, migración 0152).
 */
export function puedeConfirmarReserva(r: ReservaMatchgo): boolean {
  if (!esPendienteAprobacion(r)) return false;
  if (r.metodo_pago_pre_reserva === 'mercadopago') {
    return r.mp_estado === 'pago_acreditado' && r.estado === 'senada';
  }
  if (r.metodo_pago_pre_reserva === 'transferencia') {
    return r.estado === 'pendiente' || r.estado === 'senada';
  }
  return false;
}

/** La pre-reserva MP ya venció sin acreditarse el pago. */
export function mpPreReservaVencida(r: ReservaMatchgo): boolean {
  return (
    r.metodo_pago_pre_reserva === 'mercadopago' &&
    r.mp_estado === 'pre_reserva' &&
    r.mp_expira_en != null &&
    new Date(r.mp_expira_en).getTime() <= Date.now()
  );
}

/** Label corto del estado de la pre-reserva / pago MP. */
export function labelMpEstado(r: ReservaMatchgo): string | null {
  switch (r.mp_estado) {
    case 'pre_reserva':
      return mpPreReservaVencida(r) ? 'Pago MP vencido' : 'Esperando pago MP';
    case 'pago_acreditado':
      return 'Seña MP acreditada';
    case 'pago_tardio':
      return 'Pago MP tardío';
    case 'confirmada':
      return 'Confirmada (MP)';
    case 'expirada':
      return 'Pre-reserva expirada';
    default:
      return null;
  }
}

/** Label del método de cobro de la seña. */
export function labelMetodoPreReserva(r: ReservaMatchgo): string {
  if (r.metodo_pago_pre_reserva === 'mercadopago') return 'Mercado Pago';
  if (r.metodo_pago_pre_reserva === 'transferencia') return 'Transferencia';
  return '—';
}

/**
 * Todas las reservas originadas en MatchGo del club activo, ordenadas de
 * la más reciente a la más antigua. Incluye pre-reservas pendientes,
 * confirmadas, señas acreditadas y canceladas.
 */
export function useReservasMatchgo() {
  const { club } = useSession();

  return useQuery<ReservaMatchgo[], Error>({
    queryKey: [RESERVAS_MATCHGO_QUERY_KEY, club?.id],
    enabled: !!club?.id,
    queryFn: async () => {
      if (!club?.id) return [];
      const { data, error } = await supabase
        .from('reservas')
        .select(
          `*,
          cancha:cancha_id(nombre),
          jugador:jugador_id(nombre, telefono),
          jugador_app:jugador_app_id(nombre_display, alias, telefono, foto_url)`,
        )
        .eq('club_id', club.id)
        .or('jugador_app_id.not.is.null,metodo_pago_pre_reserva.not.is.null')
        .order('fecha', { ascending: false })
        .order('hora_inicio', { ascending: false })
        .limit(500);
      if (error) throw new Error(mapPostgrestError(error));
      return (data ?? []) as unknown as ReservaMatchgo[];
    },
    staleTime: 1000 * 20,
  });
}

/**
 * Confirma una reserva MatchGo desde el club: llama a `/api/confirm-booking`,
 * que registra la seña (transferencia), marca `club_confirmada_en`, avisa al
 * jugador por push/email y notifica al resto del club. Misma integración que
 * usa `DetalleReservaDialog`.
 */
export function useConfirmarReservaMatchgo() {
  const queryClient = useQueryClient();
  return useMutation<Reserva, Error, number>({
    mutationFn: async (reservaId) => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Tu sesión venció. Volvé a iniciar sesión.');
      const apiUrl = Capacitor.isNativePlatform()
        ? 'https://matchogo.vercel.app/api/confirm-booking'
        : '/api/confirm-booking';
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ reserva_id: reservaId }),
      });
      const result = await response.json();
      if (!response.ok || !result.success || !result.reserva) {
        throw new Error(result.error || 'No pudimos confirmar el turno.');
      }
      return result.reserva as Reserva;
    },
    onSuccess: (_data, reservaId) => {
      // 'reservas' es prefijo de las keys del día; 'reservas-matchgo' es esta lista.
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_QUERY_KEY] });
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_COUNT_KEY] });
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_QUERY_KEY_BASE] });
      void queryClient.invalidateQueries({ queryKey: ['reserva-pagos', reservaId] });
    },
  });
}

/**
 * Rechaza/cancela una reserva MatchGo pendiente. Usa `fn_cancelar_reserva`,
 * que conserva las señas como penalidad y libera el slot de la grilla.
 */
export function useRechazarReservaMatchgo() {
  const queryClient = useQueryClient();
  return useMutation<Reserva, Error, number>({
    mutationFn: async (reservaId) => {
      const { data, error } = await supabase.rpc('fn_cancelar_reserva', {
        p_reserva_id: reservaId,
      });
      if (error) throw new Error(mapPostgrestError(error));
      if (!data) throw new Error('La función respondió sin datos.');
      return data as Reserva;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_QUERY_KEY] });
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_MATCHGO_COUNT_KEY] });
      void queryClient.invalidateQueries({ queryKey: [RESERVAS_QUERY_KEY_BASE] });
    },
  });
}
