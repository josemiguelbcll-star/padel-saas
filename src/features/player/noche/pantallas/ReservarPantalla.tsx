import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';
import type { DeporteId } from '@/lib/deportes';
import { useDesafios } from '../../hooks/useDesafios';
import { useJugadorAmigos } from '../../hooks/useJugadorAmigos';
import { useTurnosLibres, type ClubConTurnos, type TurnoLibre } from '../hooks/useTurnosLibres';
import { usePrecioTurno } from '../hooks/usePrecioTurno';
import { Boton, DosLineas, Pie, Segmentos, TextoError, Titulo, Vacio, Volver } from '../ui';
import { diaCorto, diaLargo, FRANJAS, franjaDe, hhmm, mensajeError, pesos, primerNombre, sumarDias, type Franja } from '../utils';

const FOTOS = ['/assets/noche/cancha.webp', '/assets/noche/paleta.webp'];

export function ReservarPantalla() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const hoy = fechaHoy();
  const pedida = params.get('fecha');
  const [fecha, setFecha] = useState(pedida && pedida >= hoy ? pedida : hoy);
  const [franja, setFranja] = useState<Franja>('Noche');
  const [ciudad, setCiudad] = useState('');
  const [deporte, setDeporte] = useState<DeporteId>('padel');
  const [elegido, setElegido] = useState<{ club: ClubConTurnos; turno: TurnoLibre } | null>(null);
  const { clubes, ciudades, deportes, isLoading, huboError } = useTurnosLibres(fecha, { ciudad: ciudad || undefined, deporte });

  // Con ?desafio=<amigo> el turno elegido se manda como desafío.
  const { amigosConfirmados } = useJugadorAmigos();
  const rival = amigosConfirmados.find((a) => a.id === params.get('desafio'));

  const dias = useMemo(() => Array.from({ length: 14 }, (_, i) => sumarDias(hoy, i)), [hoy]);
  const enFranja = clubes
    .map((c) => ({ ...c, turnos: c.turnos.filter((t) => franjaDe(hhmm(t.hora)) === franja) }))
    .filter((c) => c.turnos.length > 0);
  const otraFranja = FRANJAS.find((f) => f !== franja && clubes.some((c) => c.turnos.some((t) => franjaDe(hhmm(t.hora)) === f)));

  return (
    <>
      <div className="mgn-lados flex shrink-0 flex-col gap-[18px] pt-5 md:pt-7" style={{ marginTop: 'env(safe-area-inset-top)' }}>
        <div className="flex items-center gap-3">
          <Volver a={rival ? '/player/perfil' : '/player'} />
          <Titulo size={26}>{rival ? `Desafiá a ${primerNombre(rival.nombre_display)}` : '¿Cuándo jugás?'}</Titulo>
        </div>
        <div className="mgn-fila -mx-5 gap-2 px-5 md:mx-0 md:px-0">
          {dias.map((d) => {
            const { nombre, numero } = diaCorto(d);
            const on = d === fecha;
            return (
              <button key={d} type="button" aria-pressed={on} onClick={() => { setFecha(d); setElegido(null); }}
                className={cn('flex min-h-[64px] w-[52px] shrink-0 md:w-auto md:min-w-0 md:flex-1 md:shrink flex-col items-center justify-center rounded-[18px]', on ? 'bg-noche-lima text-noche-fondo' : 'bg-noche-panel')}>
                <span className="text-[13px] font-semibold">{nombre}</span>
                <span className="mgn-titulo text-[21px] leading-[26px]">{numero}</span>
              </button>
            );
          })}
        </div>
        <div className="contents md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:gap-4">
        <Segmentos etiqueta="Momento del día" opciones={FRANJAS} valor={franja} onCambio={(f) => { setFranja(f); setElegido(null); }} />
        {(ciudades.length > 1 || deportes.length > 1) && (
          <div className="flex gap-2.5">
            {ciudades.length > 1 && (
              <select aria-label="Ciudad" value={ciudad} onChange={(e) => { setCiudad(e.target.value); setElegido(null); }} className="min-h-[44px] min-w-0 flex-1 rounded-full border-0 bg-noche-panel px-4 text-[15px] font-semibold">
                <option value="">Todas las ciudades</option>
                {ciudades.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            )}
            {deportes.length > 1 && (
              <select aria-label="Deporte" value={deporte} onChange={(e) => { setDeporte(e.target.value as DeporteId); setElegido(null); }} className="min-h-[44px] min-w-0 flex-1 rounded-full border-0 bg-noche-panel px-4 text-[15px] font-semibold">
                {deportes.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
              </select>
            )}
          </div>
        )}
        </div>
      </div>

      <div className="mgn-dos flex min-h-0 flex-1 flex-col">
      <div className="mgn-cuerpo mgn-desliza flex min-h-0 flex-1 flex-col gap-3.5 p-5">
        {isLoading && enFranja.length === 0 && [0, 1].map((i) => <div key={i} className="mgn-espera h-[232px] shrink-0 rounded-[20px]" />)}
        {huboError && <TextoError>No pudimos consultar todos los clubes. Revisá tu conexión.</TextoError>}
        {!isLoading && enFranja.length === 0 && (
          <Vacio titulo="No queda lugar" texto={otraFranja ? `Ese día hay horarios a la ${otraFranja.toLowerCase()}.` : 'Probá con otro día.'}>
            {otraFranja
              ? <Boton chico onClick={() => setFranja(otraFranja)}>Ver a la {otraFranja.toLowerCase()}</Boton>
              : <Boton chico onClick={() => { setFecha(sumarDias(fecha, 1)); setElegido(null); }}>Ver el día siguiente</Boton>}
          </Vacio>
        )}
        {enFranja.map((c, i) => (
          <article key={c.club.id} className="shrink-0 overflow-hidden rounded-[20px] bg-noche-panel lg:grid lg:grid-cols-[200px_minmax(0,1fr)]">
            <button type="button" aria-label={`Ver ${c.club.nombre}`} onClick={() => navigate(`/player/club/${c.club.slug}?fecha=${fecha}`)} className="relative block h-28 w-full lg:h-full">
              <img src={c.club.portada_url ?? FOTOS[i % FOTOS.length]} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '50% 68%' }} />
              <span className="mgn-velo-panel absolute inset-0 lg:hidden" />
            </button>
            <div className="flex flex-col gap-3.5 px-4 pb-4 lg:p-5">
              <div className="flex items-end justify-between gap-2.5">
                <DosLineas a={<span className="text-[19px]">{c.club.nombre}</span>}
                  b={[c.club.canchas.every((x) => x.cubierta) ? 'Techada' : c.club.canchas.some((x) => x.cubierta) ? 'Techada y al aire libre' : 'Al aire libre', c.club.direccion].filter(Boolean).join(', ')} />
                {c.precio !== null && <span className="text-[16px] font-bold">{pesos(c.precio)}</span>}
              </div>
              <div className="grid grid-cols-4 gap-2">
                {c.turnos.map((t) => {
                  const on = elegido?.club.club.id === c.club.id && elegido.turno.hora === t.hora;
                  return (
                    <button key={t.hora} type="button" aria-pressed={on} onClick={() => setElegido({ club: c, turno: t })}
                      className={cn('min-h-[48px] rounded-[14px] text-[17px] font-bold', on ? 'bg-noche-lima text-noche-fondo' : 'bg-noche-boton')}>
                      {hhmm(t.hora)}
                    </button>
                  );
                })}
              </div>
            </div>
          </article>
        ))}
      </div>
      <aside className="mgn-lateral shrink-0">
        {elegido ? <Elegido {...elegido} fecha={fecha} rival={rival ?? null} /> : (
          <div className="hidden md:block"><Vacio titulo="Elegí un horario" texto="Acá vas a ver el precio y el resumen antes de reservar." /></div>
        )}
      </aside>
      </div>
    </>
  );
}

function Elegido({ club, turno, fecha, rival }: { club: ClubConTurnos; turno: TurnoLibre; fecha: string; rival: { id: string; nombre_display: string } | null }) {
  const navigate = useNavigate();
  const { crearDesafio } = useDesafios();
  const [error, setError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const cancha = turno.canchas[0];
  const dur = cancha?.duraciones.includes(90) ? 90 : cancha?.duraciones[0] ?? 90;
  const { data: precio } = usePrecioTurno(cancha?.cancha_id ?? null, fecha, turno.hora, dur);

  async function desafiar() {
    if (!rival || !cancha) return;
    setEnviando(true);
    setError(null);
    try {
      await crearDesafio({ jugador_id_para: rival.id, club_id: club.club.id, cancha_id: cancha.cancha_id, fecha, hora_inicio: turno.hora, duracion_min: dur });
      navigate('/player/perfil');
    } catch (e) {
      setError(mensajeError(e));
      setEnviando(false);
    }
  }

  return (
    <Pie>
      {error && <TextoError>{error}</TextoError>}
      <div className="flex items-center gap-3.5 md:flex-col md:items-stretch md:gap-5">
        <DosLineas a={`${diaLargo(fecha)}, ${hhmm(turno.hora)}`} b={[club.club.nombre, `${dur} min`, precio ? pesos(precio.total) : null].filter(Boolean).join(', ')} />
        {rival
          ? <Boton chico className="min-h-[52px] px-7 text-[17px]" disabled={enviando} onClick={() => void desafiar()}>{enviando ? 'Enviando...' : 'Desafiar'}</Boton>
          : <Boton chico className="min-h-[52px] px-7 text-[17px]" onClick={() => navigate(`/player/pagar?club=${club.club.slug}&fecha=${fecha}&hora=${turno.hora}`)}>Seguir</Boton>}
      </div>
    </Pie>
  );
}
