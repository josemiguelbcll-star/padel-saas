import { useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';

/** Una invitación/solicitud de partido pendiente vence a las 24 hs (misma
 *  regla que el trigger trg_validar_respuesta_participante, migración 0199). */
export const PENDIENTE_PARTIDO_TTL_MS = 24 * 60 * 60 * 1000;

interface PartidoConFecha {
  reserva?: { fecha?: string | null; hora_inicio?: string | null } | null;
  fecha_manual?: string | null;
  hora_inicio_manual?: string | null;
}

/** Timestamp de inicio del partido (reserva o datos manuales). */
export function inicioPartidoMs(p: PartidoConFecha): number | null {
  const fecha = p.reserva?.fecha ?? p.fecha_manual ?? null;
  const hora = (p.reserva?.hora_inicio ?? p.hora_inicio_manual ?? '').slice(0, 5);
  if (!fecha || !hora) return null;
  const ms = new Date(`${fecha}T${hora}:00`).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** true si la fila pendiente ya no se puede aceptar (24 hs o partido empezado). */
export function pendientePartidoVencido(
  creadoEn: string | null | undefined,
  partidoInicio: number | null,
): boolean {
  if (!creadoEn) return true;
  if (Date.now() - new Date(creadoEn).getTime() > PENDIENTE_PARTIDO_TTL_MS) return true;
  return partidoInicio !== null && partidoInicio < Date.now();
}

export interface PartidoAbiertoDb {
  id: number;
  reserva_id: number | null;
  organizador_id: string;
  categoria: string;
  faltan_jugadores: number;
  posicion_buscada: string;
  nota: string | null;
  visibilidad: 'cualquiera' | 'amigos';
  creado_en: string;
  club_nombre_manual: string | null;
  cancha_nombre_manual: string | null;
  fecha_manual: string | null;
  hora_inicio_manual: string | null;
  reserva: {
    fecha: string;
    hora_inicio: string;
    club: { nombre: string } | null;
    cancha: { nombre: string } | null;
  } | null;
  organizador: {
    id: string;
    nombre_display: string;
    alias: string | null;
    foto_url: string | null;
  } | null;
  participantes: Array<{
    id: number;
    jugador_app_id: string;
    confirmado: boolean;
    solicitado_by: 'organizador' | 'jugador';
    creado_en: string | null;
    asistio: boolean | null;
    calificacion_nivel: string | null;
    jugador: {
      nombre_display: string;
      alias: string | null;
      foto_url: string | null;
    } | null;
  }>;
}

export function usePartidosAbiertos() {
  const queryClient = useQueryClient();

  useEffect(() => {
    const channelId = `partidos-abiertos-${Math.random().toString(36).substring(2, 9)}`;
    const channel = supabase
      .channel(channelId)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'partidos_abiertos' },
        () => {
          void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'partido_participantes' },
        () => {
          void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
          void queryClient.invalidateQueries({ queryKey: ['invitaciones-pendientes'] });
        }
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [queryClient]);

  const query = useQuery<PartidoAbiertoDb[]>({
    queryKey: ['partidos-abiertos'],
    queryFn: async () => {
      // Permitir calificar partidos de hasta 7 días de antigüedad
      const limitDate = new Date();
      limitDate.setDate(limitDate.getDate() - 7);
      const limiteFechaStr = limitDate.toISOString().slice(0, 10);

      // 1. Obtener partidos abiertos activos y recientes
      const { data: partidos, error: partidosError } = await supabase
        .from('partidos_abiertos')
        .select(`
          id,
          reserva_id,
          organizador_id,
          categoria,
          faltan_jugadores,
          posicion_buscada,
          nota,
          visibilidad,
          creado_en,
          club_nombre_manual,
          cancha_nombre_manual,
          fecha_manual,
          hora_inicio_manual,
          reserva:reserva_id(
            fecha,
            hora_inicio,
            club:club_id(nombre),
            cancha:cancha_id(nombre)
          ),
          organizador:jugadores_app(
            id,
            nombre_display,
            alias,
            foto_url
          )
        `)
        .order('creado_en', { ascending: false });

      if (partidosError) throw partidosError;

      // Filtrar fechas vigentes y recientes (reserva.fecha o fecha_manual >= limiteFechaStr)
      const partidosFiltrados = (partidos ?? []).filter((p: any) => {
        const fecha = p.reserva ? p.reserva.fecha : p.fecha_manual;
        return fecha && fecha >= limiteFechaStr;
      });

      // 2. Obtener participantes e invitaciones para estos partidos
      const partidoIds = partidosFiltrados.map(p => p.id);
      if (partidoIds.length === 0) return [];

      const { data: participants, error: partError } = await supabase
        .from('partido_participantes')
        .select(`
          id,
          partido_abierto_id,
          jugador_app_id,
          confirmado,
          solicitado_by,
          creado_en,
          asistio,
          calificacion_nivel,
          jugador:jugadores_app(
            nombre_display,
            alias,
            foto_url
          )
        `)
        .in('partido_abierto_id', partidoIds);

      if (partError) throw partError;

      const participantsGrouped = new Map<number, any[]>();
      for (const part of (participants ?? [])) {
        if (!participantsGrouped.has(part.partido_abierto_id)) {
          participantsGrouped.set(part.partido_abierto_id, []);
        }
        participantsGrouped.get(part.partido_abierto_id)!.push({
          id: part.id,
          jugador_app_id: part.jugador_app_id,
          confirmado: part.confirmado,
          solicitado_by: part.solicitado_by,
          creado_en: part.creado_en,
          asistio: part.asistio,
          calificacion_nivel: part.calificacion_nivel,
          jugador: part.jugador as any,
        });
      }

      return partidosFiltrados.map((p: any) => ({
        id: p.id,
        reserva_id: p.reserva_id,
        organizador_id: p.organizador_id,
        categoria: p.categoria,
        faltan_jugadores: p.faltan_jugadores,
        posicion_buscada: p.posicion_buscada,
        nota: p.nota,
        visibilidad: p.visibilidad,
        creado_en: p.creado_en,
        club_nombre_manual: p.club_nombre_manual,
        cancha_nombre_manual: p.cancha_nombre_manual,
        fecha_manual: p.fecha_manual,
        hora_inicio_manual: p.hora_inicio_manual,
        reserva: p.reserva,
        organizador: p.organizador,
        participantes: participantsGrouped.get(p.id) ?? [],
      })) as PartidoAbiertoDb[];
    },
    staleTime: 1000 * 30, // 30 segundos
  });

  return {
    partidos: query.data ?? [],
    isLoading: query.isLoading,
    refetch: () => query.refetch(),
  };
}

export function useInvitacionesPendientes() {
  return useQuery({
    queryKey: ['invitaciones-pendientes'],
    queryFn: async () => {
      const { data: { session } } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) return [];

      const { data: jugadorApp } = await supabase
        .from('jugadores_app')
        .select('id')
        .eq('auth_user_id', user.id)
        .maybeSingle();

      if (!jugadorApp) return [];

      const { data, error } = await supabase
        .from('partido_participantes')
        .select(`
          id,
          confirmado,
          solicitado_by,
          creado_en,
          partido:partido_abierto_id(
            id,
            categoria,
            posicion_buscada,
            nota,
            organizador:jugadores_app(
              nombre_display,
              alias,
              foto_url
            ),
            club_nombre_manual,
            cancha_nombre_manual,
            fecha_manual,
            hora_inicio_manual,
            reserva:reserva_id(
              fecha,
              hora_inicio,
              club:club_id(nombre),
              cancha:cancha_id(nombre)
            )
          )
        `)
        .eq('jugador_app_id', jugadorApp.id)
        .eq('confirmado', false)
        .eq('solicitado_by', 'organizador');

      if (error) throw error;

      // Filtrar invitaciones vencidas: >24 hs desde creado_en o partido ya empezado
      // (misma regla que el trigger de la migración 0199).
      return ((data ?? []) as { creado_en: string | null; partido: PartidoConFecha | null }[]).filter(
        (inv) =>
          inv.partido &&
          !pendientePartidoVencido(inv.creado_en, inicioPartidoMs(inv.partido)),
      );
    },
    staleTime: 1000 * 30,
  });
}

import {
  notificarInvitacionPartido,
  notificarSolicitudUnirse,
  notificarRespuestaPartido,
} from '@/lib/notifications';

export function usePartidosMutations() {
  const queryClient = useQueryClient();

  const getMiJugadorApp = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) throw new Error('Sin sesión activa');

    const { data: jugadorApp } = await supabase
      .from('jugadores_app')
      .select('id, nombre_display, alias')
      .eq('auth_user_id', user.id)
      .single();

    if (!jugadorApp) throw new Error('Perfil de jugador no encontrado');
    return jugadorApp;
  };

  const publicarPartido = useMutation({
    mutationFn: async (params: {
      reservaId: number | null;
      categoria: string;
      faltanJugadores: number;
      posicionBuscada: string;
      nota: string;
      visibilidad: 'cualquiera' | 'amigos';
      clubNombreManual?: string;
      canchaNombreManual?: string;
      fechaManual?: string;
      horaInicioManual?: string;
    }) => {
      const miJugador = await getMiJugadorApp();

      const { data, error } = await supabase
        .from('partidos_abiertos')
        .insert({
          reserva_id: params.reservaId,
          organizador_id: miJugador.id,
          categoria: params.categoria,
          faltan_jugadores: params.faltanJugadores,
          posicion_buscada: params.posicionBuscada,
          nota: params.nota || null,
          visibilidad: params.visibilidad,
          club_nombre_manual: params.clubNombreManual || null,
          cancha_nombre_manual: params.canchaNombreManual || null,
          fecha_manual: params.fechaManual || null,
          hora_inicio_manual: params.horaInicioManual || null,
        })
        .select()
        .single();

      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
    },
  });

  const invitarAmigo = useMutation({
    mutationFn: async (params: { partidoId: number; amigoId: string }) => {
      const miJugador = await getMiJugadorApp();

      const { data, error } = await supabase
        .from('partido_participantes')
        .insert({
          partido_abierto_id: params.partidoId,
          jugador_app_id: params.amigoId,
          confirmado: false,
          solicitado_by: 'organizador',
        })
        .select()
        .single();

      if (error) throw error;

      // Obtener datos del partido para enriquecer la notificación
      try {
        const { data: p } = await supabase
          .from('partidos_abiertos')
          .select(`
            id,
            club_nombre_manual,
            cancha_nombre_manual,
            fecha_manual,
            hora_inicio_manual,
            reserva:reserva_id(
              fecha,
              hora_inicio,
              club:club_id(nombre),
              cancha:cancha_id(nombre)
            )
          `)
          .eq('id', params.partidoId)
          .single();

        const clubNombre = (p?.reserva as any)?.club?.nombre || p?.club_nombre_manual || 'Club';
        const canchaNombre = (p?.reserva as any)?.cancha?.nombre || p?.cancha_nombre_manual || '';
        const fecha = (p?.reserva as any)?.fecha || p?.fecha_manual || '';
        const hora = (p?.reserva as any)?.hora_inicio || p?.hora_inicio_manual || '';
        const miNombre = miJugador.alias ? `@${miJugador.alias}` : (miJugador.nombre_display || 'Un amigo');

        await notificarInvitacionPartido({
          amigoJugadorId: params.amigoId,
          organizadorNombre: miNombre,
          clubNombre,
          canchaNombre,
          fecha,
          hora,
          partidoId: params.partidoId,
          participanteId: data.id,
        });
      } catch (notifErr) {
        console.warn('[invitarAmigo] Error al enviar notificación:', notifErr);
      }

      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
    },
  });

  const solicitarUnirse = useMutation({
    mutationFn: async (params: { partidoId: number }) => {
      const miJugador = await getMiJugadorApp();
      const { data, error } = await supabase
        .from('partido_participantes')
        .insert({
          partido_abierto_id: params.partidoId,
          jugador_app_id: miJugador.id,
          confirmado: false,
          solicitado_by: 'jugador',
        })
        .select()
        .single();

      if (error) throw error;

      // Obtener datos del partido para notificar al organizador
      try {
        const { data: p } = await supabase
          .from('partidos_abiertos')
          .select(`
            id,
            organizador_id,
            club_nombre_manual,
            fecha_manual,
            hora_inicio_manual,
            reserva:reserva_id(
              fecha,
              hora_inicio,
              club:club_id(nombre)
            )
          `)
          .eq('id', params.partidoId)
          .single();

        if (p?.organizador_id) {
          const clubNombre = (p?.reserva as any)?.club?.nombre || p?.club_nombre_manual || '';
          const fecha = (p?.reserva as any)?.fecha || p?.fecha_manual || '';
          const hora = (p?.reserva as any)?.hora_inicio || p?.hora_inicio_manual || '';
          const solicitanteNombre = miJugador.alias ? `@${miJugador.alias}` : (miJugador.nombre_display || 'Un jugador');

          await notificarSolicitudUnirse({
            organizadorJugadorId: p.organizador_id,
            solicitanteNombre,
            clubNombre,
            fecha,
            hora,
            partidoId: params.partidoId,
            participanteId: data.id,
          });
        }
      } catch (notifErr) {
        console.warn('[solicitarUnirse] Error al enviar notificación:', notifErr);
      }

      return data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
    },
  });

  const responderInvitacion = useMutation({
    mutationFn: async (params: { participanteId: number; aceptar: boolean }) => {
      const miJugador = await getMiJugadorApp();

      // Consultar participante y partido antes de modificar
      const { data: partRow } = await supabase
        .from('partido_participantes')
        .select(`
          id,
          jugador_app_id,
          solicitado_by,
          partido:partido_abierto_id(
            id,
            organizador_id,
            club_nombre_manual,
            fecha_manual,
            hora_inicio_manual,
            reserva:reserva_id(
              fecha,
              hora_inicio,
              club:club_id(nombre)
            )
          )
        `)
        .eq('id', params.participanteId)
        .maybeSingle();

      if (params.aceptar) {
        const { data, error } = await supabase
          .from('partido_participantes')
          .update({ confirmado: true })
          .eq('id', params.participanteId)
          .select()
          .single();

        if (error) throw error;

        // Notificar a la contraparte
        if (partRow && partRow.partido) {
          const p: any = partRow.partido;
          const esSolicitudUnirse = partRow.solicitado_by === 'jugador';
          const destinatarioId = esSolicitudUnirse ? partRow.jugador_app_id : p.organizador_id;
          const clubNombre = p.reserva?.club?.nombre || p.club_nombre_manual || '';
          const fecha = p.reserva?.fecha || p.fecha_manual || '';
          const hora = p.reserva?.hora_inicio || p.hora_inicio_manual || '';
          const emisorNombre = miJugador.alias ? `@${miJugador.alias}` : (miJugador.nombre_display || 'Un jugador');

          await notificarRespuestaPartido({
            jugadorDestinoId: destinatarioId,
            emisorNombre,
            clubNombre,
            fecha,
            hora,
            aceptado: true,
            esSolicitudUnirse,
          }).catch(() => {});
        }

        return data;
      } else {
        const { error } = await supabase
          .from('partido_participantes')
          .delete()
          .eq('id', params.participanteId);

        if (error) throw error;

        if (partRow && partRow.partido) {
          const p: any = partRow.partido;
          const esSolicitudUnirse = partRow.solicitado_by === 'jugador';
          const destinatarioId = esSolicitudUnirse ? partRow.jugador_app_id : p.organizador_id;
          const clubNombre = p.reserva?.club?.nombre || p.club_nombre_manual || '';
          const fecha = p.reserva?.fecha || p.fecha_manual || '';
          const hora = p.reserva?.hora_inicio || p.hora_inicio_manual || '';
          const emisorNombre = miJugador.alias ? `@${miJugador.alias}` : (miJugador.nombre_display || 'Un jugador');

          await notificarRespuestaPartido({
            jugadorDestinoId: destinatarioId,
            emisorNombre,
            clubNombre,
            fecha,
            hora,
            aceptado: false,
            esSolicitudUnirse,
          }).catch(() => {});
        }

        return null;
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
      void queryClient.invalidateQueries({ queryKey: ['invitaciones-pendientes'] });
    },
  });

  const eliminarPartido = useMutation({
    mutationFn: async (partidoId: number) => {
      const { error } = await supabase
        .from('partidos_abiertos')
        .delete()
        .eq('id', partidoId);

      if (error) throw error;
      return null;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['partidos-abiertos'] });
    },
  });

  return {
    publicarPartido,
    invitarAmigo,
    solicitarUnirse,
    responderInvitacion,
    eliminarPartido,
  };
}
