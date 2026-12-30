import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { useDesafios } from '../../hooks/useDesafios';
import { useJugadorAmigos } from '../../hooks/useJugadorAmigos';
import { useNotificaciones } from '../../hooks/useNotificaciones';
import { usePlayerProfile } from '../../hooks/usePlayerProfile';
import { useReservasInvitaciones } from '../../hooks/useReservasInvitaciones';
import {
  inicioPartidoMs, pendientePartidoVencido, usePartidosAbiertos, usePartidosMutations,
} from '../../hooks/usePartidosAbiertos';
import { diaConNumero, hhmm, nombreCategoria, primerNombre } from '../utils';

export interface Pendiente {
  clave: string;
  nombre: string;
  foto: string | null;
  titulo: string;
  detalle: string;
  /** Lo que se lee después de aceptar. */
  aceptado: string;
  responder: (aceptar: boolean) => Promise<unknown>;
}

const cuando = (club: string | null | undefined, fecha: string | null | undefined, hora: string | null | undefined) =>
  [club, fecha && hora ? `${diaConNumero(fecha)}, ${hhmm(hora)}` : null].filter(Boolean).join(', ');

/** Todo lo que espera una respuesta. Sale de las tablas, no de los avisos: si
 *  un aviso se borra, el pedido se sigue viendo. */
export function usePendientes(): Pendiente[] {
  const queryClient = useQueryClient();
  const { profile } = usePlayerProfile();
  const { solicitudesRecibidas, confirmarAmigo, rechazarAmigo } = useJugadorAmigos();
  const { partidos } = usePartidosAbiertos();
  const { responderInvitacion: responderPartido } = usePartidosMutations();
  const { desafios, aceptarDesafio, rechazarDesafio } = useDesafios();
  const { responderInvitacion: responderReserva } = useReservasInvitaciones();
  const { notificaciones } = useNotificaciones();

  // Una invitación a reserva nueva llega siempre con su aviso.
  const ultimoAviso = notificaciones.find((n) => n.tipo === 'invitacion_reserva')?.id ?? 0;
  const { data: invitaciones = [] } = useQuery<{ id: number; invita: { nombre_display: string; foto_url: string | null } | null }[], Error>({
    queryKey: ['reservas-invitaciones', 'mias', profile.id, ultimoAviso],
    enabled: !!profile.id,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('reserva_invitaciones')
        .select('id, invita:invita_jugador_app_id(nombre_display, foto_url)')
        .eq('invitado_jugador_app_id', profile.id)
        .eq('estado', 'pendiente');
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as { id: number; invita: { nombre_display: string; foto_url: string | null } | null }[];
    },
  });

  return useMemo(() => {
    const lista: Pendiente[] = [];
    for (const i of invitaciones) {
      const nombre = i.invita?.nombre_display ?? 'Un amigo';
      const meta = notificaciones.find((n) => n.tipo === 'invitacion_reserva' && Number(n.metadata?.invitacion_id) === i.id)?.metadata as
        { club_nombre?: string; fecha?: string; hora_inicio?: string } | undefined;
      lista.push({
        clave: `reserva-${i.id}`, nombre, foto: i.invita?.foto_url ?? null, titulo: `${primerNombre(nombre)} te invita a jugar`,
        detalle: cuando(meta?.club_nombre, meta?.fecha, meta?.hora_inicio) || 'Cancha reservada', aceptado: 'Vas a jugar',
        responder: (si) => responderReserva(i.id, si),
      });
    }
    for (const p of partidos) {
      const inicio = inicioPartidoMs(p);
      for (const x of p.participantes) {
        if (x.confirmado || pendientePartidoVencido(x.creado_en, inicio)) continue;
        const meInvitan = x.solicitado_by === 'organizador' && x.jugador_app_id === profile.id;
        const mePiden = x.solicitado_by === 'jugador' && p.organizador_id === profile.id;
        if (!meInvitan && !mePiden) continue;
        const quien = meInvitan ? p.organizador : x.jugador;
        const nombre = quien?.nombre_display ?? 'Un jugador';
        lista.push({
          clave: `partido-${x.id}`, nombre, foto: quien?.foto_url ?? null,
          titulo: meInvitan ? `${primerNombre(nombre)} te invita a jugar` : `${primerNombre(nombre)} quiere sumarse`,
          detalle: cuando(p.club_nombre_manual, p.fecha_manual, p.hora_inicio_manual), aceptado: meInvitan ? 'Vas a jugar' : 'Ya es parte del partido',
          responder: async (si) => {
            await responderPartido.mutateAsync({ participanteId: x.id, aceptar: si });
            await queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
          },
        });
      }
    }
    for (const d of desafios) {
      if (d.estado !== 'pendiente' || d.soyElProponente || new Date(`${d.fecha}T${d.hora_inicio}`).getTime() < Date.now()) continue;
      lista.push({
        clave: `desafio-${d.id}`, nombre: d.nombre_de, foto: null, titulo: `${primerNombre(d.nombre_de)} te desafía`,
        detalle: cuando(d.club_nombre, d.fecha, d.hora_inicio), aceptado: 'Desafío aceptado, la cancha quedó reservada',
        responder: async (si) => {
          await (si ? aceptarDesafio(d.id) : rechazarDesafio(d.id));
          await queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
        },
      });
    }
    for (const a of solicitudesRecibidas) {
      lista.push({
        clave: `amigo-${a.id}`, nombre: a.nombre_display, foto: a.foto_url, titulo: `${primerNombre(a.nombre_display)} quiere ser tu amigo`,
        detalle: a.categoria ? `${nombreCategoria(a.categoria)} categoría` : a.alias ? `@${a.alias}` : 'Jugador de MatchGo', aceptado: 'Ya son amigos',
        responder: (si) => (si ? confirmarAmigo(a.id) : rechazarAmigo(a.id)),
      });
    }
    return lista;
  }, [invitaciones, notificaciones, partidos, desafios, solicitudesRecibidas, profile.id, responderReserva, responderPartido, aceptarDesafio, rechazarDesafio, confirmarAmigo, rechazarAmigo, queryClient]);
}
