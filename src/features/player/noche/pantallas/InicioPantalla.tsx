import { useNavigate } from 'react-router-dom';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';
import { usePlayerProfile } from '../../hooks/usePlayerProfile';
import { usePartidosAbiertos, inicioPartidoMs } from '../../hooks/usePartidosAbiertos';
import { useNoticiasAppFeed } from '../../hooks/useNoticiasAppFeed';
import { NoticiaCard } from '../../components/NoticiaCard';
import { TyTPartnerCard } from '../../components/TyTPartnerCard';
import { estaConfirmado, lugaresLibres, useMisPartidos } from '../hooks/useMisPartidos';
import { useTurnosLibres } from '../hooks/useTurnosLibres';
import { Avatar, Boton, DosLineas, Icono, Logo, Subtitulo, TextoError, Titulo } from '../ui';
import { diaConNumero, diaLargo, hhmm, pesos, sumarDias, textoFaltan, nombreCategoria } from '../utils';

export function InicioPantalla() {
  const navigate = useNavigate();
  const { proximos, isLoading, error } = useMisPartidos();
  const proximo = proximos[0];

  return (
    <div className="mgn-desliza flex-1 pb-7">
      <div className="mgn-lados-md md:pt-7">
      <div className="relative h-[408px] overflow-hidden md:h-[380px] md:rounded-[28px] md:bg-noche-barra">
        <img src="/assets/noche/cancha.webp" alt="" className="mgn-foto absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '50% 62%' }} />
        <div className="mgn-velo-inicio absolute inset-0" />
        <div className="absolute left-5 top-5 md:hidden" style={{ marginTop: 'env(safe-area-inset-top)' }}><Logo /></div>
        <div className="absolute inset-x-5 bottom-0 flex flex-col gap-3.5 md:inset-y-0 md:left-10 md:right-auto md:w-[56%] md:justify-center md:gap-7">
          {isLoading ? (
            <div className="mgn-espera h-[120px] rounded-[20px]" />
          ) : error ? (
            <TextoError>No pudimos cargar tus partidos. Revisá tu conexión.</TextoError>
          ) : proximo ? (
            <ProximoPartido p={proximo} />
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Titulo size={40}>¿Cuándo jugamos?</Titulo>
                <span className="text-[16px]" style={{ color: '#dce5fa' }}>No tenés partidos agendados.</span>
              </div>
              <div className="flex md:max-w-[260px]"><Boton onClick={() => navigate('/player/reservar')}>Reservar cancha</Boton></div>
            </>
          )}
        </div>
      </div>
      </div>
      <div className="flex flex-col gap-6 pt-[26px] md:gap-10 md:pt-10">
        <HayLugar />
        <PartidoQueBusca />
        <Novedades />
      </div>
    </div>
  );
}

function ProximoPartido({ p }: { p: ReturnType<typeof useMisPartidos>['proximos'][number] }) {
  const navigate = useNavigate();
  const libres = lugaresLibres(p);
  const confirmado = estaConfirmado(p);
  const debeSena = !confirmado && p.es_mia && !p.tiene_comprobante && p.mp_estado !== 'pago_acreditado';
  const [texto, ruta] = debeSena
    ? ['Pagar la seña', '/player/partidos']
    : p.es_mia && confirmado && libres > 0
      ? [`${textoFaltan(libres)}, invitá`, `/player/armar/${p.id}`]
      : ['Ver partido', '/player/partidos'];
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className="text-[15px] font-semibold text-noche-lima">Tu próximo partido</span>
        <Titulo size={40}>{diaLargo(p.fecha)}, {hhmm(p.hora_inicio)}</Titulo>
        <span className="text-[16px]" style={{ color: '#dce5fa' }}>{p.club_nombre}, {p.cancha_nombre}</span>
      </div>
      <div className="flex items-center justify-between gap-3 md:justify-start md:gap-6">
        <div className="flex items-center" aria-label={`Equipo: ${p.jugadores.map((j) => j.nombre).join(', ')}`} role="img">
          {p.jugadores.slice(0, 4).map((j, i) => (
            <Avatar key={`${j.nombre}-${i}`} nombre={j.nombre} puesto={i} className={i > 0 ? '-ml-2.5 border-[3px] border-noche-fondo' : 'border-[3px] border-noche-fondo'} />
          ))}
          {libres > 0 && <span className="-ml-2.5 flex h-11 w-11 items-center justify-center rounded-full border-2 border-dashed border-noche-lima bg-noche-fondo text-[20px] font-semibold text-noche-lima">+</span>}
        </div>
        <Boton chico onClick={() => navigate(ruta)}>{texto}</Boton>
      </div>
    </>
  );
}

function HayLugar() {
  const navigate = useNavigate();
  const hoy = fechaHoy();
  const deHoy = useTurnosLibres(hoy, { deporte: 'padel' });
  const hayHoy = deHoy.clubes.some((c) => c.turnos.length > 0);
  const manana = sumarDias(hoy, 1);
  // Se consulta igual: suele ser el próximo toque del jugador.
  const deManana = useTurnosLibres(manana, { deporte: 'padel' });
  const usarHoy = hayHoy || deHoy.isLoading;
  const fecha = usarHoy ? hoy : manana;
  const { clubes, isLoading } = usarHoy ? deHoy : deManana;
  const fichas = clubes
    .flatMap((c) => c.turnos.map((t) => ({ c, t })))
    .sort((a, b) => a.t.hora.localeCompare(b.t.hora))
    .slice(0, 10);
  if (!isLoading && fichas.length === 0) return null;

  return (
    <section className="flex flex-col gap-3">
      <div className="mgn-lados flex items-center justify-between">
        <Subtitulo>{usarHoy ? 'Hoy todavía hay lugar' : 'Mañana hay lugar'}</Subtitulo>
        <button type="button" onClick={() => navigate(`/player/reservar?fecha=${fecha}`)} className="min-h-[44px] text-[15px] font-semibold text-noche-lima">Ver todo</button>
      </div>
      <div className="mgn-fila mgn-lados gap-2.5 md:grid md:grid-cols-4 md:gap-3.5 lg:grid-cols-5">
        {isLoading && fichas.length === 0
          ? [0, 1, 2].map((i) => <div key={i} className="mgn-espera h-[100px] w-[136px] shrink-0 rounded-[18px] md:w-auto" />)
          : fichas.map(({ c, t }) => (
            <button key={`${c.club.slug}-${t.hora}`} type="button"
              onClick={() => navigate(`/player/pagar?club=${c.club.slug}&fecha=${fecha}&hora=${t.hora}`)}
              className="flex w-[136px] shrink-0 flex-col gap-1 md:w-auto md:p-[18px] rounded-[18px] bg-noche-panel p-3.5 text-left">
              <span className="mgn-titulo text-[25px] leading-[30px]">{hhmm(t.hora)}</span>
              <span className="w-full truncate text-[14px] font-semibold">{c.club.nombre}</span>
              <span className="text-[14px] text-noche-tenue">
                {c.precio !== null ? pesos(c.precio) : t.canchas.length === 1 ? '1 cancha' : `${t.canchas.length} canchas`}
              </span>
            </button>
          ))}
      </div>
    </section>
  );
}

function PartidoQueBusca() {
  const navigate = useNavigate();
  const { profile } = usePlayerProfile();
  const { partidos } = usePartidosAbiertos();
  const abiertos = partidos.filter((p) => {
    const inicio = inicioPartidoMs(p);
    const confirmados = p.participantes.filter((x) => x.confirmado).length;
    return inicio !== null && inicio > Date.now() && p.organizador_id !== profile.id
      && confirmados < p.faltan_jugadores && !p.participantes.some((x) => x.jugador_app_id === profile.id);
  });
  const p = abiertos.find((x) => x.categoria === profile.categoria) ?? abiertos[0];
  if (!p) return null;
  const faltan = p.faltan_jugadores - p.participantes.filter((x) => x.confirmado).length;
  return (
    <section className="mgn-lados">
      <button type="button" onClick={() => navigate('/player/abiertos')} className="flex min-h-[64px] w-full items-center gap-3.5 rounded-[18px] bg-noche-azul px-4 py-3.5 text-left">
        <Icono n="cancha" size={32} grosor={1.6} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[16px] font-bold">
            {textoFaltan(faltan)} el {diaConNumero(p.fecha_manual ?? '').toLowerCase()}, {hhmm(p.hora_inicio_manual ?? '')}
          </span>
          <span className="text-[14px]" style={{ color: '#e6eeff' }}>
            {nombreCategoria(p.categoria)}{p.categoria === profile.categoria ? ' categoría, como vos' : p.categoria === 'Abierto' ? ', cualquier categoría' : ' categoría'}
          </span>
        </div>
        <Icono n="seguir" size={20} />
      </button>
    </section>
  );
}

function Novedades() {
  const { data: noticias = [] } = useNoticiasAppFeed();
  return (
    <section className="mgn-lados flex flex-col gap-4">
      {noticias.length > 0 && (
        <>
          <Subtitulo>Novedades de los clubes</Subtitulo>
          <div className="mgn-fila -mx-5 gap-3 px-5 md:mx-0 md:grid md:grid-cols-2 md:px-0 lg:grid-cols-3">
            {noticias.slice(0, 8).map((n) => <div key={n.id} className="w-[300px] shrink-0 md:w-auto"><NoticiaCard noticia={n} /></div>)}
          </div>
        </>
      )}
      <DosLineas a={<span className="mgn-titulo text-[18px]">T&T Pádel</span>} />
      <div className="md:max-w-[560px]"><TyTPartnerCard /></div>
    </section>
  );
}
