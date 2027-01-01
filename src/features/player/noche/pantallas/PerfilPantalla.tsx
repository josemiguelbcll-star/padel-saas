import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { useDesafios } from '../../hooks/useDesafios';
import { useJugadorAmigos } from '../../hooks/useJugadorAmigos';
import { usePlayerProfile } from '../../hooks/usePlayerProfile';
import { ConfigurarNotificacionesModal } from '../../components/ConfigurarNotificacionesModal';
import { FichaJugadorModal } from '../../components/FichaJugadorModal';
import { PlayerProfileDialog } from '../../components/PlayerProfileDialog';
import { EditPerfilScreen } from '../../tabs/EditPerfilScreen';
import { useMisPartidos } from '../hooks/useMisPartidos';
import { Avatar, Boton, DosLineas, Hoja, Icono, Subtitulo, TextoError, Titulo, Vacio } from '../ui';
import { iniciales, mensajeError, nombreCategoria } from '../utils';

const ESCALA = [['8va', 18], ['7ta', 28], ['6ta', 40], ['5ta', 50], ['4ta', 60], ['3ra', 70], ['2da', 80], ['1ra', 90]] as const;

export function PerfilPantalla({ clubNombre, esAdmin, onSalir }: { clubNombre: string | null; esAdmin: boolean; onSalir: () => void }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { profile, saveProfile, isSaving, isLoading } = usePlayerProfile();
  const { amigosConfirmados, solicitudesEnviadas, isLoading: cargandoAmigos } = useJugadorAmigos();
  const { desafios } = useDesafios();
  const { proximos, pasados } = useMisPartidos();
  const [notificaciones, setNotificaciones] = useState(false);
  const [ficha, setFicha] = useState(false);
  const [verJugador, setVerJugador] = useState<string | null>(null);
  const buscar = params.get('buscar') === '1';
  const editar = params.get('editar') === '1';
  const cerrar = () => setParams({}, { replace: true });

  const { data: resumen } = useQuery<{ jugados: number; ganados: number; veces: Record<string, number> }, Error>({
    queryKey: ['resumen-jugador', profile.id],
    enabled: !!profile.id,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('fn_mi_resumen_jugador');
      if (error) throw new Error(error.message);
      return data as { jugados: number; ganados: number; veces: Record<string, number> };
    },
  });

  const posicion = ESCALA.findIndex(([c]) => c === profile.categoria);
  const desafiado = (id: string) => desafios.some((d) => d.estado === 'pendiente' && d.jugador_app_id_para === id && new Date(`${d.fecha}T${d.hora_inicio}`).getTime() > Date.now());

  if (editar && !isLoading) {
    return <EditPerfilScreen initial={profile} isSaving={isSaving} onCancel={cerrar} onSave={async (p) => { await saveProfile(p); cerrar(); }} />;
  }

  return (
    <>
      <div className="mgn-perfil mgn-desliza flex-1 pb-7">
        <div className="mgn-perfil-foto relative h-[272px] overflow-hidden">
          <img src={profile.avatar_url ?? '/assets/noche/jugador.webp'} alt="" className="absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '50% 20%' }} />
          <div className="mgn-velo-pie absolute inset-0" />
          <button type="button" onClick={() => setParams({ editar: '1' })} className="absolute right-5 top-5 min-h-[44px] rounded-full px-[18px] text-[15px] font-bold" style={{ background: 'rgba(7,18,46,.7)', marginTop: 'env(safe-area-inset-top)' }}>Editar</button>
          <div className="absolute inset-x-5 bottom-1.5 flex flex-col gap-1">
            <Titulo size={36}>{profile.nombre || 'Tu perfil'}</Titulo>
            <span className="text-[16px] font-semibold" style={{ color: '#dce5fa' }}>
              {resumen && resumen.jugados > 0
                ? `${resumen.jugados} ${resumen.jugados === 1 ? 'partido' : 'partidos'}, ${resumen.ganados} ${resumen.ganados === 1 ? 'ganado' : 'ganados'}`
                : profile.alias ? `@${profile.alias}` : 'Cargá el resultado de tus partidos'}
            </span>
          </div>
        </div>

        <div className="mgn-perfil-cuerpo flex flex-col gap-[26px] px-5 pt-[22px]">
          {posicion >= 0 ? (
            <section className="mgn-perfil-nivel flex flex-col gap-3.5">
              <Subtitulo>Jugás en {nombreCategoria(profile.categoria)}</Subtitulo>
              <div role="img" aria-label={`Escala de categorías, de 8va a 1ra. Estás en ${nombreCategoria(profile.categoria)}`} className="flex items-end gap-1.5">
                {ESCALA.map(([c, alto], i) => (
                  <div key={c} className="flex flex-1 flex-col items-center gap-2">
                    <span className="w-full rounded-md" style={{ height: alto, background: i === posicion ? 'var(--mgn-lima)' : i < posicion ? '#5b76b8' : 'var(--mgn-boton)' }} />
                    <span className={i === posicion ? 'text-[13px] font-bold text-noche-lima' : 'text-[13px] text-noche-tenue'}>{nombreCategoria(c)}</span>
                  </div>
                ))}
              </div>
            </section>
          ) : !isLoading && (
            <div className="mgn-perfil-nivel"><Vacio titulo={profile.categoria === 'libre' ? 'Jugás libre' : '¿En qué categoría jugás?'} texto="La usamos para mostrarte partidos de tu nivel.">
              <Boton chico onClick={() => setParams({ editar: '1' })}>Elegir categoría</Boton>
            </Vacio></div>
          )}

          <section className="mgn-perfil-amigos flex flex-col gap-3.5">
            <div className="flex items-center justify-between">
              <Subtitulo>Amigos</Subtitulo>
              <button type="button" onClick={() => setParams({ buscar: '1' })} className="min-h-[44px] text-[15px] font-semibold text-noche-lima">Agregar</button>
            </div>
            {cargandoAmigos && <div className="mgn-espera h-[120px] rounded-[20px]" />}
            {!cargandoAmigos && amigosConfirmados.length === 0 && <Vacio titulo="Sumá a tu grupo" texto="Con tus amigos acá, armar un partido son dos toques." />}
            {amigosConfirmados.map((a) => {
              const veces = resumen?.veces[a.id] ?? 0;
              const ya = desafiado(a.id);
              return (
                <div key={a.id} className="flex items-center gap-3.5">
                  <button type="button" onClick={() => setVerJugador(a.id)} className="flex min-w-0 flex-1 items-center gap-3.5 text-left">
                    <Avatar nombre={a.nombre_display} foto={a.foto_url} size={48} />
                    <DosLineas a={a.nombre_display} b={[a.categoria ? nombreCategoria(a.categoria) : null, veces > 0 ? `jugaron ${veces} ${veces === 1 ? 'vez' : 'veces'}` : 'todavía no jugaron'].filter(Boolean).join(', ')} />
                  </button>
                  <Boton chico tono={ya ? 'oscuro' : 'lima'} disabled={ya} onClick={() => navigate(`/player/reservar?desafio=${a.id}`)}>{ya ? 'Desafiado' : 'Desafiar'}</Boton>
                </div>
              );
            })}
            {solicitudesEnviadas.length > 0 && <p className="text-[14px] text-noche-tenue">Esperan respuesta: {solicitudesEnviadas.map((a) => a.nombre_display).join(', ')}</p>}
          </section>

          <section className="mgn-perfil-ajustes flex flex-col">
            {esAdmin && <Ajuste onClick={() => navigate('/app')}>Ir al sistema de {clubNombre ?? 'tu club'}</Ajuste>}
            <Ajuste onClick={() => setFicha(true)}>Mi ficha de jugador</Ajuste>
            <Ajuste onClick={() => setNotificaciones(true)}>Notificaciones</Ajuste>
            <Ajuste onClick={onSalir}>Cerrar sesión</Ajuste>
          </section>
        </div>
      </div>
      {buscar && <BuscarJugadores onCerrar={cerrar} onVer={setVerJugador} />}
      {verJugador && <PlayerProfileDialog jugadorId={verJugador} onClose={() => setVerJugador(null)} />}
      {ficha && <FichaJugadorModal profile={profile} historial={pasados} proximas={proximos} iniciales={iniciales(profile.nombre)} onClose={() => setFicha(false)} />}
      {notificaciones && <ConfigurarNotificacionesModal onClose={() => setNotificaciones(false)} jugadorId={profile.id ?? ''} nombreJugador={profile.nombre} />}
    </>
  );
}

function Ajuste({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-[56px] items-center justify-between border-t border-noche-panel text-left text-[16px] font-semibold">
      {children}<Icono n="seguir" size={18} className="text-noche-tenue" />
    </button>
  );
}

interface JugadorHallado { id: string; nombre_display: string; alias: string | null; categoria: string | null; foto_url: string | null }

function BuscarJugadores({ onCerrar, onVer }: { onCerrar: () => void; onVer: (id: string) => void }) {
  const { profile } = usePlayerProfile();
  const { amigos, agregarAmigo } = useJugadorAmigos();
  const [texto, setTexto] = useState('');
  const [consulta, setConsulta] = useState('');
  const [enviando, setEnviando] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Fuera los caracteres con significado en el filtro de la API.
    const id = window.setTimeout(() => setConsulta(texto.replace(/[,()%*\\"]/g, ' ').trim()), 300);
    return () => window.clearTimeout(id);
  }, [texto]);

  const { data: hallados = [], isFetching } = useQuery<JugadorHallado[], Error>({
    queryKey: ['buscar-jugadores', consulta],
    enabled: consulta.length >= 2,
    queryFn: async () => {
      const { data, error: e } = await supabase.from('jugadores_app').select('id, nombre_display, alias, categoria, foto_url')
        .eq('activo', true).or(`nombre_display.ilike.%${consulta}%,alias.ilike.%${consulta}%`).limit(20);
      if (e) throw new Error(e.message);
      return (data ?? []) as JugadorHallado[];
    },
  });
  const lista = hallados.filter((j) => j.id !== profile.id);

  async function agregar(j: JugadorHallado) {
    setEnviando(j.id);
    setError(null);
    try { await agregarAmigo(j); } catch (e) { setError(mensajeError(e)); } finally { setEnviando(null); }
  }

  return (
    <Hoja titulo="Agregar amigos" onCerrar={onCerrar}>
      <label className="mgn-campo flex min-h-[52px] items-center gap-3 rounded-full bg-noche-panel px-4">
        <span className="sr-only">Nombre o alias</span>
        <Icono n="buscar" className="text-noche-tenue" />
        <input autoFocus value={texto} onChange={(e) => setTexto(e.target.value)} placeholder="Nombre o alias" className="min-w-0 flex-1 bg-transparent text-[16px] placeholder:text-noche-tenue" />
      </label>
      {error && <TextoError>{error}</TextoError>}
      <div className="flex min-h-[220px] flex-col gap-3">
        {consulta.length >= 2 && !isFetching && lista.length === 0 && <p className="text-[15px] text-noche-tenue">No encontramos a nadie con ese nombre.</p>}
        {lista.map((j) => {
          const rel = amigos.find((a) => a.id === j.id);
          return (
            <div key={j.id} className="flex items-center gap-3.5">
              <button type="button" onClick={() => onVer(j.id)} className="flex min-w-0 flex-1 items-center gap-3.5 text-left">
                <Avatar nombre={j.nombre_display} foto={j.foto_url} size={48} />
                <DosLineas a={j.nombre_display} b={[j.alias ? `@${j.alias}` : null, j.categoria ? nombreCategoria(j.categoria) : null].filter(Boolean).join(', ') || 'Jugador'} />
              </button>
              <Boton chico tono={rel ? 'oscuro' : 'lima'} disabled={!!rel || enviando === j.id} onClick={() => void agregar(j)}>
                {rel?.confirmado ? 'Amigos' : rel ? 'Pedido' : enviando === j.id ? 'Enviando...' : 'Agregar'}
              </Boton>
            </div>
          );
        })}
      </div>
    </Hoja>
  );
}
