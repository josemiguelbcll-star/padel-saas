import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { supabase } from '@/lib/supabase';
import { usePlayerProfile } from '../../hooks/usePlayerProfile';
import { useJugadorAmigos, type Amigo } from '../../hooks/useJugadorAmigos';
import { useReservasInvitaciones } from '../../hooks/useReservasInvitaciones';
import { usePartidosMutations } from '../../hooks/usePartidosAbiertos';
import { compartirPartido } from '../compartir';
import { estaConfirmado, lugaresLibres, useMisPartidos, type JugadorDelTurno, type MiPartido } from '../hooks/useMisPartidos';
import { Avatar, Boton, CanchaPerspectiva, Icono, Pie, Subtitulo, TextoError, Titulo, Vacio, Volver } from '../ui';
import { diaLargo, hhmm, mensajeError, primerNombre, textoFaltan } from '../utils';

/** Dónde se para cada uno. El primero (abajo a la izquierda) es quien reservó. */
const PUESTOS = [{ left: 68, top: 168 }, { left: 194, top: 168 }, { left: 82, top: 66 }, { left: 180, top: 66 }] as const;

export function ArmarPantalla() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { proximos, isLoading } = useMisPartidos();
  const p = proximos.find((x) => x.id === Number(id));
  if (p) return <Armar p={p} />;
  return (
    <div className="mgn-lados flex flex-1 flex-col gap-5 py-5">
      <Volver a="/player/partidos" />
      {isLoading ? <div className="mgn-espera h-[340px] rounded-[20px]" /> : (
        <Vacio titulo="No encontramos ese partido" texto="Puede que ya se haya jugado o que el club lo haya cancelado.">
          <Boton chico onClick={() => navigate('/player/partidos')}>Ver mis partidos</Boton>
        </Vacio>
      )}
    </div>
  );
}

function Armar({ p }: { p: MiPartido }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { profile } = usePlayerProfile();
  const { amigosConfirmados } = useJugadorAmigos();
  const { invitarAmigo } = useReservasInvitaciones();
  const { publicarPartido } = usePartidosMutations();
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const confirmado = estaConfirmado(p);
  const puede = p.es_mia && confirmado;
  const libres = lugaresLibres(p);
  const enEquipo = new Set([...p.aceptaron, ...p.jugadores.flatMap((j) => (j.jugador_app_id ? [j.jugador_app_id] : []))]);
  const titulo = p.cupo === null ? 'Armá el equipo' : libres === 0 ? 'Equipo completo' : libres === p.cupo - 1 ? 'Armá el equipo' : textoFaltan(libres);

  async function hacer(clave: string, accion: () => Promise<void>) {
    if (ocupado) return;
    setOcupado(clave);
    setError(null);
    try {
      await accion();
      await queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
    } catch (e) {
      setError(mensajeError(e));
    } finally {
      setOcupado(null);
    }
  }

  const invitar = (a: Amigo) => hacer(a.id, () => invitarAmigo(a, p, profile.nombre || 'Un amigo'));
  const quitar = (j: JugadorDelTurno) => hacer(j.jugador_app_id ?? '', async () => {
    const { error: e } = await supabase.rpc('fn_cancelar_invitacion_reserva', { p_invitacion_id: j.invitacion_id });
    if (e) throw e;
  });
  const abrir = () => hacer('abrir', async () => {
    await publicarPartido.mutateAsync({
      reservaId: p.id, categoria: profile.categoria && profile.categoria !== 'libre' ? profile.categoria : 'Abierto',
      faltanJugadores: Math.min(3, Math.max(1, libres)), posicionBuscada: 'Cualquiera', nota: '', visibilidad: 'cualquiera',
    });
    navigate('/player/abiertos');
  });

  return (
    <div className="mgn-armar flex min-h-0 flex-1 flex-col">
      <div className="mgn-cuerpo mgn-desliza flex flex-1 flex-col">
        <div className="mgn-armar-titulo flex shrink-0 flex-col gap-4 px-5 pt-5" style={{ marginTop: 'env(safe-area-inset-top)' }}>
          <div className="flex items-center justify-between">
            <Volver a="/player" />
            {confirmado && (
              <span className="flex min-h-[34px] items-center gap-1.5 rounded-full bg-noche-verde px-3.5 text-[14px] font-bold text-noche-fondo"><Icono n="check" size={16} grosor={3.2} />Cancha confirmada</span>
            )}
          </div>
          <div className="flex flex-col gap-1">
            <Titulo size={32}>{titulo}</Titulo>
            <span className="text-[16px]" style={{ color: '#dce5fa' }}>{diaLargo(p.fecha)}, {hhmm(p.hora_inicio)}, {p.club_nombre}</span>
          </div>
        </div>

        <div className="mgn-cancha relative mx-auto mt-[22px] h-[310px] w-[350px] shrink-0">
          <CanchaPerspectiva />
          {PUESTOS.map((xy, i) => {
            const j = p.jugadores[i];
            const pendiente = j?.estado === 'pendiente';
            const quitable = pendiente && p.es_mia;
            return (
              <div key={i} className="absolute flex w-[88px] flex-col items-center gap-1" style={xy}>
                {j ? (
                  <button type="button" disabled={!quitable || ocupado !== null} onClick={() => void quitar(j)}
                    aria-label={quitable ? `Cancelar la invitación a ${j.nombre}` : `${j.nombre}, ${pendiente ? 'todavía no respondió' : 'juega'}`}
                    className="mgn-entra relative rounded-full !opacity-100">
                    <Avatar nombre={j.nombre} puesto={i} size={58} className={cn('border-[3px] border-white', pendiente && 'border-dashed')} />
                    {pendiente && <span className="absolute -right-1 -top-1 flex h-6 w-6 items-center justify-center rounded-full bg-noche-ambar text-noche-fondo"><Icono n="reloj" size={15} grosor={2.8} /></span>}
                  </button>
                ) : (
                  <span className="flex h-[58px] w-[58px] items-center justify-center rounded-full border-[2.5px] border-dashed border-noche-lima text-[28px] text-noche-lima" style={{ background: 'rgba(7,18,46,.6)' }}>+</span>
                )}
                <span className="max-w-full truncate rounded-[10px] bg-noche-fondo px-2 py-0.5 text-[13px] font-semibold">
                  {j ? (i === 0 && p.es_mia ? 'Vos' : primerNombre(j.nombre)) : 'Libre'}
                </span>
              </div>
            );
          })}
        </div>
        {p.jugadores.length > 4 && <p className="mgn-armar-mas px-5 text-center text-[14px] md:hidden text-noche-tenue">y {p.jugadores.length - 4} más: {p.jugadores.slice(4).map((j) => primerNombre(j.nombre)).join(', ')}</p>}

        <div className="mgn-armar-amigos flex flex-col gap-3.5 pb-5 pt-5 md:pt-8">
          <div className="flex flex-col gap-3.5 px-5 md:px-0">
            {error && <TextoError>{error}</TextoError>}
            {!puede ? (
              <p className="text-[15px] leading-relaxed text-noche-tenue">{p.es_mia ? 'Vas a poder invitar cuando el club confirme el turno.' : 'El equipo lo arma quien reservó la cancha.'}</p>
            ) : amigosConfirmados.length > 0 ? <Subtitulo>Tocá a un amigo para sumarlo</Subtitulo> : (
              <Vacio titulo="Todavía no tenés amigos acá" texto="Mandales el link por WhatsApp: se suman aunque no tengan la app.">
                <Boton chico tono="oscuro" onClick={() => navigate('/player/perfil?buscar=1')}>Buscar jugadores</Boton>
              </Vacio>
            )}
          </div>
          {puede && amigosConfirmados.length > 0 && (
            <div className="mgn-fila gap-2.5 px-5 md:max-h-[300px] md:flex-wrap md:overflow-y-auto md:px-1 md:py-1">
              {amigosConfirmados.map((a) => {
                const ya = enEquipo.has(a.id);
                return (
                  <button key={a.id} type="button" aria-pressed={ya} disabled={ya || ocupado !== null || (p.cupo !== null && libres === 0)} onClick={() => void invitar(a)}
                    className="flex min-h-[84px] w-[66px] shrink-0 flex-col items-center gap-1.5">
                    <Avatar nombre={a.nombre_display} foto={a.foto_url} size={56} />
                    <span className="w-full truncate text-center text-[14px] font-semibold">{ocupado === a.id ? 'Enviando' : primerNombre(a.nombre_display)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      <Pie>
        <div className="flex gap-2.5">
          {puede && <Boton tono="oscuro" disabled={ocupado !== null} onClick={() => void hacer('link', () => compartirPartido(p))}><Icono n="mensaje" />Mandar link</Boton>}
          {puede && p.cupo !== null && libres > 0
            ? p.partido_abierto_id !== null
              ? <Boton onClick={() => navigate('/player/abiertos')}>Ver pedidos</Boton>
              : <Boton disabled={ocupado !== null} onClick={() => void abrir()}>Abrir a otros</Boton>
            : <Boton onClick={() => navigate('/player/partidos')}>Ver partido</Boton>}
        </div>
      </Pie>
    </div>
  );
}
