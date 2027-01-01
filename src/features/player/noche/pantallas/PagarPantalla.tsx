import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { useClubPublico } from '@/features/landing/hooks/useClubPublico';
import { useDisponibilidadClub } from '@/features/landing/hooks/useDisponibilidadClub';
import { useReservarDesdeApp, type ReservaAppConfirmada } from '@/features/landing/hooks/useReservarDesdeApp';
import { ComprobanteSena } from '../ComprobanteSena';
import { agruparTurnos } from '../hooks/useTurnosLibres';
import { usePrecioTurno } from '../hooks/usePrecioTurno';
import { avisarAlClub, pagarConMercadoPago } from '../pagarSena';
import { Boton, DosLineas, Icono, Pie, Subtitulo, TextoError, Titulo, Vacio, Volver } from '../ui';
import { diaLargo, hhmm, mensajeError, pesos } from '../utils';

type Metodo = 'mercadopago' | 'transferencia';

export function PagarPantalla() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const slug = params.get('club') ?? '';
  const fecha = params.get('fecha') ?? '';
  const hora = params.get('hora') ?? '';
  const { data: datos, isLoading: cargandoClub, isError } = useClubPublico(slug);
  const disponibilidad = useDisponibilidadClub(slug, fecha);
  const { reservar, isLoading: reservando, error: errorReserva } = useReservarDesdeApp();

  const [canchaElegida, setCancha] = useState<number | null>(Number(params.get('cancha')) || null);
  const [durElegida, setDur] = useState<number | null>(Number(params.get('dur')) || null);
  const [metodoElegido, setMetodo] = useState<Metodo | null>(null);
  const [reserva, setReserva] = useState<ReservaAppConfirmada | null>(null);
  const [enviado, setEnviado] = useState(false);
  const [errorPago, setErrorPago] = useState<string | null>(null);

  const canchas = useMemo(
    () => agruparTurnos(disponibilidad.data ?? [], fecha).find((t) => hhmm(t.hora) === hhmm(hora))?.canchas ?? [],
    [disponibilidad.data, fecha, hora],
  );
  const cancha = canchas.find((c) => c.cancha_id === canchaElegida) ?? canchas[0];
  const dur = cancha
    ? (durElegida && cancha.duraciones.includes(durElegida) ? durElegida : cancha.duraciones.includes(90) ? 90 : cancha.duraciones[0] ?? null)
    : null;
  const precio = usePrecioTurno(cancha?.cancha_id ?? null, fecha, hora, dur);
  const conMp = datos?.club.mercadopago_habilitado === true;
  const metodo: Metodo = metodoElegido ?? (conMp ? 'mercadopago' : 'transferencia');
  const pideSena = (precio.data?.sena ?? 0) > 0;

  async function abrirMercadoPago(id: number) {
    if (!datos) return;
    setErrorPago(null);
    try {
      await pagarConMercadoPago(id, datos.club.id);
    } catch (e) {
      setErrorPago(mensajeError(e));
    }
  }

  async function confirmar() {
    if (!cancha || !dur) return;
    const r = await reservar({ cancha_id: cancha.cancha_id, fecha, hora_inicio: hora, duracion_min: dur, metodo_pago: metodo });
    if (!r) return;
    void avisarAlClub(r.reserva_id);
    if (r.confirmada) {
      navigate(`/player/armar/${r.reserva_id}`, { replace: true });
      return;
    }
    setReserva(r);
    if (metodo === 'mercadopago') await abrirMercadoPago(r.reserva_id);
  }

  const nombreCancha = reserva?.cancha_nombre ?? cancha?.nombre;
  const encabezado = (
    <div className="mgn-lados-md shrink-0 md:pt-7">
    <div className="relative h-[236px] overflow-hidden md:h-[190px] md:rounded-[28px] md:bg-noche-barra">
      <img src={datos?.club.portada_url ?? '/assets/noche/paleta.webp'} alt="" className="mgn-foto absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '50% 66%' }} />
      <div className="mgn-velo-pie absolute inset-0" />
      <div className="absolute left-5 top-5 md:left-7 md:top-0 md:flex md:h-full md:items-center" style={{ marginTop: 'env(safe-area-inset-top)' }}><Volver sobreFoto a={reserva ? '/player/partidos' : undefined} /></div>
      <div className="absolute inset-x-5 bottom-1 flex flex-col gap-1 md:inset-y-0 md:left-24 md:w-[52%] md:justify-center">
        <Titulo size={32}>{fecha ? `${diaLargo(fecha)}, ${hhmm(hora)}` : 'Reservar'}</Titulo>
        <span className="text-[16px]" style={{ color: '#dce5fa' }}>
          {[datos?.club.nombre, nombreCancha, dur || reserva ? `${reserva?.duracion_min ?? dur} minutos` : null].filter(Boolean).join(', ')}
        </span>
      </div>
    </div>
    </div>
  );

  if (reserva) {
    return (
      <>
        {encabezado}
        {enviado ? (
          <div className="mgn-dos flex min-h-0 flex-1 flex-col">
            <div className="mgn-cuerpo flex min-h-0 flex-1 flex-col gap-[18px] px-5 pt-7">
              <div className="flex items-center gap-3.5">
                <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-noche-verde text-noche-fondo"><Icono n="check" size={30} grosor={3} /></span>
                <Titulo size={26}>Comprobante enviado</Titulo>
              </div>
              <p className="text-[17px] leading-[26px]" style={{ color: '#dce5fa' }}>El horario queda guardado mientras el club lo revisa. Te avisamos apenas lo confirme.</p>
            </div>
            <div className="mgn-lateral shrink-0"><Pie><Boton onClick={() => navigate('/player/partidos', { replace: true })}>Ver mi partido</Boton></Pie></div>
          </div>
        ) : metodo === 'transferencia' ? (
          <div className="mgn-desliza mgn-lados flex-1 py-[22px]"><div className="md:max-w-[620px]">
            <ComprobanteSena reservaId={reserva.reserva_id} alias={reserva.cbu_alias} monto={reserva.monto_sena} venceEn={reserva.vence_en ?? null} onSubido={() => setEnviado(true)} />
          </div></div>
        ) : (
          <div className="mgn-dos flex min-h-0 flex-1 flex-col">
            <div className="mgn-cuerpo flex min-h-0 flex-1 flex-col gap-4 px-5 pt-6">
              <Subtitulo>{errorPago ? 'La cancha está guardada' : 'Abriendo Mercado Pago...'}</Subtitulo>
              <p className="text-[16px] leading-relaxed text-noche-tenue">Tenés 15 minutos para pagar la seña. Cuando se acredita, el turno se confirma solo.</p>
              {errorPago && <TextoError>{errorPago}</TextoError>}
            </div>
            <div className="mgn-lateral shrink-0"><Pie><Boton onClick={() => void abrirMercadoPago(reserva.reserva_id)}>Pagar {pesos(reserva.monto_sena)}</Boton></Pie></div>
          </div>
        )}
      </>
    );
  }

  const cargando = cargandoClub || disponibilidad.isLoading;
  const sinTurno = !cargando && !cancha;
  // En celular va en el cuerpo; en computadora, junto al botón.
  const montos = precio.data && !sinTurno && !cargando && (
    <dl className="flex flex-col gap-3">
      {pideSena && <Renglon a="Seña ahora" b={pesos(precio.data.sena)} grande />}
      {pideSena && <Renglon a="Lo que queda, en el club" b={pesos(precio.data.total - precio.data.sena)} />}
      <Renglon a="Total de la cancha" b={pesos(precio.data.total)} grande={!pideSena} />
    </dl>
  );
  return (
    <>
      {encabezado}
      <div className="mgn-dos flex min-h-0 flex-1 flex-col">
      <div className="mgn-cuerpo mgn-desliza flex min-h-0 flex-1 flex-col gap-6 px-5 py-[22px]">
        {isError ? <TextoError>No pudimos cargar el club. Volvé a intentar.</TextoError>
          : cargando ? <div className="mgn-espera h-[170px] rounded-[20px]" />
          : sinTurno ? (
            <Vacio titulo="Ese horario ya se ocupó" texto="Elegí otro, suele haber lugar cerca.">
              <Boton chico onClick={() => navigate(`/player/reservar?fecha=${fecha}`)}>Ver horarios</Boton>
            </Vacio>
          ) : (
            <>
              {canchas.length > 1 && (
                <Opciones titulo="Cancha" valores={canchas.map((c) => ({ id: c.cancha_id, texto: c.nombre }))} valor={cancha?.cancha_id ?? null} onElegir={(id) => { setCancha(id); setDur(null); }} />
              )}
              {cancha && cancha.duraciones.length > 1 && (
                <Opciones titulo="Duración" valores={cancha.duraciones.map((d) => ({ id: d, texto: `${d} min` }))} valor={dur} onElegir={setDur} />
              )}
              {precio.isLoading ? <div className="mgn-espera h-[170px] rounded-[20px]" />
                : !precio.data ? <TextoError>Este club todavía no cargó el precio de ese horario.</TextoError>
                : pideSena ? (
                  <section className="flex flex-col gap-3">
                    <Subtitulo>¿Cómo pagás la seña?</Subtitulo>
                    {conMp && <Medio on={metodo === 'mercadopago'} a="Mercado Pago" b="Se confirma al instante" onClick={() => setMetodo('mercadopago')} />}
                    <Medio on={metodo === 'transferencia'} a="Transferencia" b="Subís el comprobante y el club confirma" onClick={() => setMetodo('transferencia')} />
                  </section>
                ) : (
                  <Vacio titulo="Sin seña" texto="Este club no la pide. El turno queda confirmado al reservar y pagás en el club." />
                )}
              <div className="md:hidden">{montos}</div>
            </>
          )}
        {errorReserva && <TextoError>{errorReserva}</TextoError>}
      </div>
      {!sinTurno && precio.data && (
        <div className="mgn-lateral shrink-0"><Pie>
          <div className="hidden md:block">{montos}</div>
          <Boton disabled={reservando} onClick={() => void confirmar()}>
            {reservando ? 'Reservando...' : !pideSena ? 'Confirmar reserva' : metodo === 'mercadopago' ? `Pagar ${pesos(precio.data.sena)}` : 'Reservar y transferir'}
          </Boton>
        </Pie></div>
      )}
      </div>
    </>
  );
}

function Opciones({ titulo, valores, valor, onElegir }: { titulo: string; valores: { id: number; texto: string }[]; valor: number | null; onElegir: (id: number) => void }) {
  return (
    <section className="flex flex-col gap-3">
      <Subtitulo>{titulo}</Subtitulo>
      <div className="mgn-fila -mx-5 gap-2 px-5 md:mx-0 md:flex-wrap md:px-0">
        {valores.map((v) => (
          <button key={v.id} type="button" aria-pressed={v.id === valor} onClick={() => onElegir(v.id)}
            className={cn('min-h-[46px] shrink-0 rounded-full px-[18px] text-[15px] font-bold', v.id === valor ? 'bg-noche-lima text-noche-fondo' : 'bg-noche-panel')}>
            {v.texto}
          </button>
        ))}
      </div>
    </section>
  );
}

function Medio({ on, a, b, onClick }: { on: boolean; a: string; b: string; onClick: () => void }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick}
      className={cn('flex min-h-[76px] w-full items-center gap-3.5 rounded-[20px] border-2 bg-noche-panel px-4 py-3.5 text-left', on ? 'border-noche-lima' : 'border-noche-panel')}>
      <span className="h-6 w-6 shrink-0 rounded-full bg-noche-fondo" style={{ border: on ? '7px solid var(--mgn-lima)' : '2px solid #8fa6db' }} />
      <DosLineas a={a} b={b} />
    </button>
  );
}

function Renglon({ a, b, grande }: { a: string; b: string; grande?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className={grande ? 'text-[16px] font-bold' : 'text-[15px] text-noche-tenue'}>{a}</dt>
      <dd className={grande ? 'text-[22px] font-bold' : 'text-[15px] font-semibold'}>{b}</dd>
    </div>
  );
}
