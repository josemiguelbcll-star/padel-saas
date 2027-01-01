import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';
import { usePlayerProfile } from '../../hooks/usePlayerProfile';
import {
  inicioPartidoMs, pendientePartidoVencido, usePartidosAbiertos, usePartidosMutations, type PartidoAbiertoDb,
} from '../../hooks/usePartidosAbiertos';
import { CalificarParticipantesDialog } from '../../components/CalificarParticipantesDialog';
import { PlayerProfileDialog } from '../../components/PlayerProfileDialog';
import { Avatar, Boton, DosLineas, Hoja, MiniCancha, Segmentos, TextoError, Titulo, Vacio } from '../ui';
import { diaConNumero, hhmm, mensajeError, nombreCategoria, primerNombre, textoFaltan } from '../utils';

const VISTAS = ['De mi categoría', 'Todos'] as const;
const DOS_HORAS = 2 * 60 * 60 * 1000;

export function AbiertosPantalla() {
  const { profile } = usePlayerProfile();
  const { partidos, isLoading } = usePartidosAbiertos();
  const [vista, setVista] = useState<(typeof VISTAS)[number]>('De mi categoría');
  const [publicando, setPublicando] = useState(false);
  const [verPerfil, setVerPerfil] = useState<string | null>(null);
  const [calificar, setCalificar] = useState<PartidoAbiertoDb | null>(null);
  const navigate = useNavigate();

  const conHora = partidos
    .map((p) => ({ p, inicio: inicioPartidoMs(p) ?? 0 }))
    .sort((a, b) => a.inicio - b.inicio);
  const futuros = conHora.filter((x) => x.inicio > Date.now()).map((x) => x.p);
  const mios = futuros.filter((p) => p.organizador_id === profile.id);
  const otros = futuros.filter((p) => p.organizador_id !== profile.id);
  const visibles = vista === 'Todos' ? otros : otros.filter((p) => p.categoria === profile.categoria || p.categoria === 'Abierto');
  const porCalificar = conHora.filter(({ p, inicio }) =>
    p.organizador_id === profile.id && inicio + DOS_HORAS < Date.now()
    && p.participantes.some((x) => x.confirmado && x.asistio === null)).map((x) => x.p);

  return (
    <>
      <div className="mgn-lados flex shrink-0 flex-col gap-4 pt-6 md:pt-8" style={{ marginTop: 'env(safe-area-inset-top)' }}>
        <Titulo size={28}>Partidos que buscan jugador</Titulo>
        <div className="contents md:flex md:items-center md:justify-between md:gap-4">
          <div className="md:w-[360px]"><Segmentos etiqueta="Qué partidos ver" opciones={VISTAS} valor={vista} onCambio={setVista} /></div>
          <Boton chico tono="panel" className="hidden md:flex" onClick={() => setPublicando(true)}>Publicar un partido</Boton>
        </div>
      </div>
      <div className="mgn-desliza mgn-lados flex min-h-0 flex-1 flex-col gap-3 py-[18px] md:grid md:grid-cols-2 md:content-start md:items-start md:gap-4 md:pb-12 md:pt-6 xl:grid-cols-3">
        {isLoading && [0, 1].map((i) => <div key={i} className="mgn-espera h-[158px] shrink-0 rounded-[20px]" />)}
        {porCalificar.map((p) => (
          <div key={`c-${p.id}`} className="flex shrink-0 items-center gap-3 rounded-[20px] bg-noche-panel px-4 py-3.5">
            <DosLineas a="¿Cómo jugaron?" b={`${diaConNumero(p.fecha_manual ?? '')}, ${p.club_nombre_manual ?? ''}`} />
            <Boton chico onClick={() => setCalificar(p)}>Calificar</Boton>
          </div>
        ))}
        {mios.map((p) => <MiPublicacion key={p.id} p={p} />)}
        {visibles.map((p) => <PartidoAbierto key={p.id} p={p} miId={profile.id ?? ''} onVerPerfil={setVerPerfil} />)}
        {!isLoading && visibles.length === 0 && (
          <Vacio titulo={vista === 'Todos' ? 'Nadie busca jugador ahora' : 'No hay de tu categoría'}
            texto={vista === 'Todos' ? 'Publicá tu partido y que se sumen a vos.' : profile.categoria ? 'Mirá todos: capaz hay uno que te sirva.' : 'Elegí tu categoría en Perfil para ver partidos de tu nivel.'}>
            {vista !== 'Todos' && (profile.categoria
              ? <Boton chico tono="oscuro" onClick={() => setVista('Todos')}>Ver todos</Boton>
              : <Boton chico tono="oscuro" onClick={() => navigate('/player/perfil?editar=1')}>Elegir categoría</Boton>)}
          </Vacio>
        )}
        <div className="flex shrink-0 md:hidden"><Boton tono="panel" onClick={() => setPublicando(true)}>Publicar un partido</Boton></div>
      </div>
      {publicando && <Publicar categoria={profile.categoria || 'Abierto'} onCerrar={() => setPublicando(false)} />}
      {verPerfil && <PlayerProfileDialog jugadorId={verPerfil} onClose={() => setVerPerfil(null)} />}
      {calificar && <CalificarParticipantesDialog partidoId={calificar.id} categoria={calificar.categoria} onClose={() => setCalificar(null)} onSuccess={() => setCalificar(null)} />}
    </>
  );
}

const confirmadosDe = (p: PartidoAbiertoDb) => p.participantes.filter((x) => x.confirmado).length;

function Encabezado({ p }: { p: PartidoAbiertoDb }) {
  return (
    <div className="flex items-center gap-3.5">
      <MiniCancha ocupados={4 - p.faltan_jugadores + confirmadosDe(p)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="mgn-titulo text-[21px] leading-[26px]">{diaConNumero(p.fecha_manual ?? '')}, {hhmm(p.hora_inicio_manual ?? '')}</span>
        <span className="text-[14px] text-noche-tenue">
          {p.club_nombre_manual}, {p.categoria === 'Abierto' ? 'cualquier categoría' : `${nombreCategoria(p.categoria)} categoría`}
        </span>
      </div>
    </div>
  );
}

function PartidoAbierto({ p, miId, onVerPerfil }: { p: PartidoAbiertoDb; miId: string; onVerPerfil: (id: string) => void }) {
  const navigate = useNavigate();
  const { solicitarUnirse, responderInvitacion } = usePartidosMutations();
  const [error, setError] = useState<string | null>(null);
  const mio = p.participantes.find((x) => x.jugador_app_id === miId && (x.confirmado || !pendientePartidoVencido(x.creado_en, inicioPartidoMs(p))));
  const faltan = p.faltan_jugadores - confirmadosDe(p);
  const nombre = primerNombre(p.organizador?.nombre_display ?? 'Un jugador');
  const ocupado = solicitarUnirse.isPending || responderInvitacion.isPending;
  const manejar = { onError: (e: unknown) => setError(mensajeError(e)), onSuccess: () => setError(null) };

  const accion = mio?.confirmado ? { texto: 'Vas a jugar', activo: false, onClick: () => navigate('/player/partidos') }
    : mio?.solicitado_by === 'organizador' ? { texto: 'Aceptar', activo: true, onClick: () => responderInvitacion.mutate({ participanteId: mio.id, aceptar: true }, manejar) }
    : mio ? { texto: 'Pedido enviado', activo: false, onClick: () => responderInvitacion.mutate({ participanteId: mio.id, aceptar: false }, manejar) }
    : faltan <= 0 ? null
    : { texto: 'Pedir lugar', activo: true, onClick: () => solicitarUnirse.mutate({ partidoId: p.id }, manejar) };

  return (
    <article className="flex shrink-0 flex-col gap-3.5 rounded-[20px] bg-noche-panel p-4">
      <Encabezado p={p} />
      {(p.nota || p.posicion_buscada !== 'Cualquiera') && (
        <p className="text-[15px]" style={{ color: '#dce5fa' }}>{[p.posicion_buscada !== 'Cualquiera' ? `Buscan ${p.posicion_buscada.toLowerCase()}` : null, p.nota].filter(Boolean).join('. ')}</p>
      )}
      <div className="flex items-center gap-2.5">
        <button type="button" aria-label={`Ver el perfil de ${nombre}`} onClick={() => onVerPerfil(p.organizador_id)} className="flex min-h-[46px] min-w-0 flex-1 items-center gap-2.5 text-left">
          <Avatar nombre={p.organizador?.nombre_display ?? '?'} foto={p.organizador?.foto_url} size={36} />
          <DosLineas a={<span className="text-[15px]">{nombre} organiza</span>} b={faltan > 0 ? textoFaltan(faltan) : 'Completo'} />
        </button>
        {accion && (
          <Boton chico tono={accion.activo ? 'lima' : 'oscuro'} disabled={ocupado} onClick={accion.onClick}
            aria-label={accion.texto === 'Pedido enviado' ? 'Pedido enviado. Tocá para cancelarlo' : undefined}>
            {ocupado ? 'Un segundo...' : accion.texto}
          </Boton>
        )}
      </div>
      {error && <TextoError>{error}</TextoError>}
    </article>
  );
}

function MiPublicacion({ p }: { p: PartidoAbiertoDb }) {
  const { responderInvitacion, eliminarPartido } = usePartidosMutations();
  const [error, setError] = useState<string | null>(null);
  const [borrando, setBorrando] = useState(false);
  const pedidos = p.participantes.filter((x) => !x.confirmado && x.solicitado_by === 'jugador' && !pendientePartidoVencido(x.creado_en, inicioPartidoMs(p)));
  const sumados = p.participantes.filter((x) => x.confirmado);
  const manejar = { onError: (e: unknown) => setError(mensajeError(e)), onSuccess: () => setError(null) };
  return (
    <article className="flex shrink-0 flex-col gap-3.5 rounded-[20px] border-2 border-noche-lima bg-noche-panel p-4">
      <Encabezado p={p} />
      {sumados.length > 0 && <p className="text-[15px] font-semibold">Se sumaron: {sumados.map((x) => primerNombre(x.jugador?.nombre_display ?? 'Jugador')).join(', ')}</p>}
      {pedidos.map((x) => (
        <div key={x.id} className="flex items-center gap-2.5">
          <Avatar nombre={x.jugador?.nombre_display ?? '?'} foto={x.jugador?.foto_url} size={36} />
          <DosLineas a={<span className="text-[15px]">{x.jugador?.nombre_display}</span>} b="Quiere sumarse" />
          <Boton chico tono="oscuro" disabled={responderInvitacion.isPending} onClick={() => responderInvitacion.mutate({ participanteId: x.id, aceptar: false }, manejar)}>No</Boton>
          <Boton chico disabled={responderInvitacion.isPending} onClick={() => responderInvitacion.mutate({ participanteId: x.id, aceptar: true }, manejar)}>Aceptar</Boton>
        </div>
      ))}
      <div className="flex items-center gap-2.5">
        <DosLineas a={<span className="text-[15px]">Tu publicación</span>} b={pedidos.length > 0 ? undefined : 'Te avisamos cuando alguien pida lugar'} />
        {borrando ? (
          <>
            <Boton chico tono="oscuro" onClick={() => setBorrando(false)}>Dejar</Boton>
            <Boton chico disabled={eliminarPartido.isPending} onClick={() => eliminarPartido.mutate(p.id, manejar)}>Sí, borrar</Boton>
          </>
        ) : <Boton chico tono="oscuro" onClick={() => setBorrando(true)}>Borrar</Boton>}
      </div>
      {error && <TextoError>{error}</TextoError>}
    </article>
  );
}

const CAMPO = 'min-h-[50px] w-full rounded-2xl border-0 bg-noche-panel px-4 text-[16px] font-semibold text-noche-texto placeholder:font-normal placeholder:text-noche-tenue';

/** Partido con cancha reservada por fuera de MatchGo. */
function Publicar({ categoria, onCerrar }: { categoria: string; onCerrar: () => void }) {
  const { publicarPartido } = usePartidosMutations();
  const [club, setClub] = useState('');
  const [fecha, setFecha] = useState(fechaHoy());
  const [hora, setHora] = useState('20:00');
  const [faltan, setFaltan] = useState<'1' | '2' | '3'>('1');
  const [cat, setCat] = useState(categoria === 'libre' ? 'Abierto' : categoria);
  const [posicion, setPosicion] = useState('Cualquiera');
  const [quien, setQuien] = useState<'Todos' | 'Mis amigos'>('Todos');
  const [nota, setNota] = useState('');

  function enviar(e: FormEvent) {
    e.preventDefault();
    publicarPartido.mutate({
      reservaId: null, categoria: cat, faltanJugadores: Number(faltan), posicionBuscada: posicion, nota: nota.trim(),
      visibilidad: quien === 'Todos' ? 'cualquiera' : 'amigos', clubNombreManual: club.trim(), fechaManual: fecha, horaInicioManual: hora,
    }, { onSuccess: onCerrar });
  }

  return (
    <Hoja titulo="Publicar un partido" onCerrar={onCerrar}>
      <form onSubmit={enviar} className="flex flex-col gap-4">
        <p className="text-[15px] leading-relaxed text-noche-tenue">Si reservaste en MatchGo, abrilo desde Equipo, en Mis partidos: se completa solo.</p>
        <label className="flex flex-col gap-1.5 text-[14px] font-semibold">Club<input required value={club} onChange={(e) => setClub(e.target.value)} className={CAMPO} /></label>
        <div className="grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1.5 text-[14px] font-semibold">Fecha<input required type="date" min={fechaHoy()} value={fecha} onChange={(e) => setFecha(e.target.value)} className={CAMPO} /></label>
          <label className="flex min-w-0 flex-col gap-1.5 text-[14px] font-semibold">Hora<input required type="time" value={hora} onChange={(e) => setHora(e.target.value)} className={CAMPO} /></label>
        </div>
        <div className="flex flex-col gap-1.5 text-[14px] font-semibold">Jugadores que faltan<Segmentos etiqueta="Jugadores que faltan" opciones={['1', '2', '3'] as const} valor={faltan} onCambio={setFaltan} /></div>
        <div className="grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1.5 text-[14px] font-semibold">Categoría
            <select value={cat} onChange={(e) => setCat(e.target.value)} className={CAMPO}>
              <option value="Abierto">Cualquiera</option>
              {['8va', '7ta', '6ta', '5ta', '4ta', '3ra', '2da', '1ra'].map((c) => <option key={c} value={c}>{nombreCategoria(c)}</option>)}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1.5 text-[14px] font-semibold">Posición
            <select value={posicion} onChange={(e) => setPosicion(e.target.value)} className={CAMPO}>
              {['Cualquiera', 'Drive', 'Revés'].map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
        </div>
        <div className="flex flex-col gap-1.5 text-[14px] font-semibold">Quién lo ve<Segmentos etiqueta="Quién lo ve" opciones={['Todos', 'Mis amigos'] as const} valor={quien} onCambio={setQuien} /></div>
        <label className="flex flex-col gap-1.5 text-[14px] font-semibold">Mensaje (opcional)<input maxLength={140} value={nota} onChange={(e) => setNota(e.target.value)} className={CAMPO} /></label>
        {publicarPartido.error && <TextoError>{mensajeError(publicarPartido.error)}</TextoError>}
        <div className="flex"><Boton type="submit" disabled={publicarPartido.isPending}>{publicarPartido.isPending ? 'Publicando...' : 'Publicar'}</Boton></div>
      </form>
    </Hoja>
  );
}
