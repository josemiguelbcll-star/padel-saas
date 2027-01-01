import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { Avatar, Boton, DosLineas, Logo, Pie, TextoError, Titulo, Vacio } from '../ui';
import { diaConNumero, hhmm, mensajeError, textoFaltan } from '../utils';

/** Guarda el link mientras la persona crea su cuenta. */
export const CLAVE_INVITACION = 'mg_invitacion_pendiente';

interface Invitacion {
  reserva_id: number;
  invita: string;
  club_nombre: string;
  cancha_nombre: string;
  cubierta: boolean | null;
  fecha: string;
  hora_inicio: string;
  hora_fin: string;
  duracion_min: number;
  cupo: number | null;
  jugadores: string[];
  vigente: boolean;
  es_mia: boolean | null;
  ya_acepte: boolean;
}

export function InvitacionPantalla({ conSesion, onIngresar }: { conSesion: boolean; onIngresar: () => void }) {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [respuesta, setRespuesta] = useState<'si' | 'no' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const { data: inv, isLoading } = useQuery<Invitacion | null, Error>({
    queryKey: ['invitacion-link', token, conSesion],
    queryFn: async () => {
      const { data, error: e } = await supabase.rpc('fn_ver_invitacion_link', { p_token: token });
      if (e) throw new Error(e.message);
      return data as Invitacion | null;
    },
  });

  useEffect(() => { if (conSesion) localStorage.removeItem(CLAVE_INVITACION); }, [conSesion]);

  async function aceptar() {
    if (!conSesion) {
      localStorage.setItem(CLAVE_INVITACION, token);
      onIngresar();
      return;
    }
    setEnviando(true);
    setError(null);
    const { error: e } = await supabase.rpc('fn_aceptar_invitacion_link', { p_token: token });
    setEnviando(false);
    if (e) { setError(mensajeError(e)); return; }
    setRespuesta('si');
    void queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
    void queryClient.invalidateQueries({ queryKey: ['invitacion-link', token] });
  }

  if (isLoading) return <div className="mgn-espera m-5 flex-1 rounded-[20px] md:m-10" />;
  if (!inv || !inv.vigente) {
    return (
      <div className="flex flex-1 flex-col gap-6 p-5 md:mx-auto md:w-full md:max-w-[560px] md:justify-center" style={{ marginTop: 'env(safe-area-inset-top)' }}>
        <Logo />
        <Vacio titulo="Esta invitación ya no sirve" texto="El partido se jugó o se canceló. Pedile a quien te invitó que te mande otra.">
          <Boton chico onClick={() => navigate('/player')}>Ir a MatchGo</Boton>
        </Vacio>
      </div>
    );
  }

  const dia = diaConNumero(inv.fecha);
  const aceptada = respuesta === 'si' || inv.ya_acepte || inv.es_mia === true;
  const libres = inv.cupo === null ? null : Math.max(0, inv.cupo - inv.jugadores.length);
  const completo = libres === 0 && !aceptada;
  return (
    <>
      <img src="/assets/noche/espera.webp" alt="" className="mgn-foto absolute inset-x-0 top-0 h-[620px] w-full object-cover md:h-full" style={{ objectPosition: '50% 40%' }} />
      <div className="mgn-velo-invita absolute inset-0" />
      <div className="mgn-lados relative py-5 md:py-8" style={{ marginTop: 'env(safe-area-inset-top)' }}><Logo /></div>
      <div className="mgn-lados relative flex flex-1 flex-col justify-end gap-[22px] pb-6 md:gap-8 md:[&>*]:max-w-[520px]">
        <div className="flex flex-col gap-3.5" aria-live="polite">
          {aceptada ? (
            <>
              <span className="text-[17px] font-semibold text-noche-lima">{inv.es_mia ? 'Es tu partido' : `Listo, avisamos a ${inv.invita}`}</span>
              <Titulo size={40}>Nos vemos el {dia.toLowerCase()}</Titulo>
            </>
          ) : respuesta === 'no' ? (
            <Titulo size={40}>Será la próxima</Titulo>
          ) : (
            <>
              <div className="flex items-center gap-3"><Avatar nombre={inv.invita} puesto={0} /><span className="text-[17px] font-semibold">{inv.invita} te invita</span></div>
              <Titulo size={40}>{dia} a las {hhmm(inv.hora_inicio)}. ¿Venís?</Titulo>
            </>
          )}
        </div>
        <div className="grid grid-cols-2 gap-x-3.5">
          <DosLineas a={inv.club_nombre} b={`${inv.cancha_nombre}${inv.cubierta ? ', techada' : ''}`} />
          <DosLineas a={`${inv.duracion_min} minutos`} b={`Termina a las ${hhmm(inv.hora_fin)}`} />
        </div>
        <div className="flex items-center gap-3">
          <div className="flex gap-1.5">{inv.jugadores.slice(0, 4).map((j, i) => <Avatar key={`${j}-${i}`} nombre={j} puesto={i} size={40} />)}</div>
          <span className="text-[15px] font-semibold" style={{ color: '#dce5fa' }}>
            {libres === null ? `Ya son ${inv.jugadores.length}` : libres === 0 ? 'Están los cuatro' : textoFaltan(libres)}
          </span>
        </div>
        {error && <TextoError>{error}</TextoError>}
      </div>
      <div className="mgn-invita-pie relative">
        <Pie>
          {aceptada ? <Boton onClick={() => navigate('/player/partidos')}>Ver el partido</Boton>
            : respuesta === 'no' || completo ? <Boton onClick={() => navigate('/player/abiertos')}>{completo ? 'Equipo completo, buscar otro' : 'Buscar otro partido'}</Boton>
            : (
              <div className="flex gap-2.5">
                <Boton tono="oscuro" onClick={() => setRespuesta('no')}>No puedo</Boton>
                <Boton disabled={enviando} onClick={() => void aceptar()}>{enviando ? 'Un segundo...' : 'Juego'}</Boton>
              </div>
            )}
        </Pie>
      </div>
    </>
  );
}
