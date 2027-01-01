import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';
import { ComprobanteSena } from '../ComprobanteSena';
import { compartirPartido } from '../compartir';
import { estaConfirmado, lugaresLibres, useMisPartidos, type MiPartido } from '../hooks/useMisPartidos';
import { pagarConMercadoPago } from '../pagarSena';
import { Avatar, Boton, DosLineas, Icono, Subtitulo, TextoError, Titulo, Vacio, type NombreIcono } from '../ui';
import { diaConNumero, diaLargo, hhmm, mensajeError, pesos, sumarDias, textoFaltan } from '../utils';

export function PartidosPantalla() {
  const navigate = useNavigate();
  const { proximos, pasados, isLoading, error, refetch } = useMisPartidos();
  const [verTodos, setVerTodos] = useState(false);
  const jugados = pasados.filter((p) => p.estado !== 'cancelada' && estaConfirmado(p));
  const limite = sumarDias(fechaHoy(), -14);
  const sinResultado = jugados.filter((p) => p.mi_resultado === null && p.fecha >= limite);
  const resto = pasados.filter((p) => !sinResultado.includes(p));
  const conLateral = sinResultado.length > 0 || resto.length > 0;

  return (
    <div className="mgn-desliza mgn-lados flex flex-1 flex-col gap-[18px] pb-6 pt-6 md:gap-7 md:pb-12 md:pt-8" style={{ marginTop: 'env(safe-area-inset-top)' }}>
      <div className="flex items-center justify-between gap-3">
        <Titulo size={26}>Mis partidos</Titulo>
        <button type="button" onClick={() => navigate('/player/abiertos')} className="min-h-[44px] text-[15px] font-semibold text-noche-lima">Buscar partido</button>
      </div>
      <div className={cn('contents', conLateral && 'md:grid md:grid-cols-[minmax(0,1fr)_300px] md:items-start md:gap-10 lg:grid-cols-[minmax(0,1fr)_340px]')}>
      <div className="contents md:flex md:min-w-0 md:flex-col md:gap-8">
      {isLoading && <div className="mgn-espera h-[330px] shrink-0 rounded-[24px]" />}
      {error && <><TextoError>No pudimos cargar tus partidos.</TextoError><div className="flex"><Boton chico onClick={() => void refetch()}>Reintentar</Boton></div></>}
      {!isLoading && !error && proximos.length === 0 && (
        <Vacio titulo="No tenés partidos agendados" texto="Reservá una cancha o sumate a un partido que busque jugador.">
          <Boton chico onClick={() => navigate('/player/reservar')}>Reservar cancha</Boton>
        </Vacio>
      )}
      {proximos.map((p) => <Ticket key={p.id} p={p} />)}
      </div>
      <div className="contents md:flex md:min-w-0 md:flex-col md:gap-8">
      {sinResultado.length > 0 && (
        <section className="flex flex-col gap-3">
          <Subtitulo>¿Cómo salió?</Subtitulo>
          {sinResultado.map((p) => <CargarResultado key={p.id} p={p} />)}
        </section>
      )}
      {resto.length > 0 && (
        <section className="flex flex-col gap-1">
          <Subtitulo>Anteriores</Subtitulo>
          {(verTodos ? resto : resto.slice(0, 3)).map((p) => (
            <div key={p.id} className="flex min-h-[60px] items-center gap-3">
              <DosLineas a={`${diaConNumero(p.fecha)}, ${p.club_nombre}`} b={`${hhmm(p.hora_inicio)}, ${p.cancha_nombre}`} />
              <span className={cn('text-[14px] font-bold', p.mi_resultado ? 'text-noche-lima' : 'text-noche-tenue')}>
                {p.estado === 'cancelada' ? (p.mp_estado === 'pago_tardio' ? 'Pago en revisión' : 'Cancelado') : p.mi_resultado === null ? 'Jugado' : p.mi_resultado ? 'Ganaste' : 'Perdiste'}
              </span>
            </div>
          ))}
          {!verTodos && resto.length > 3 && <button type="button" onClick={() => setVerTodos(true)} className="min-h-[44px] self-start text-[15px] font-semibold text-noche-lima">Ver todos</button>}
        </section>
      )}
      </div>
      </div>
    </div>
  );
}

type Paso = { titulo: string; detalle: string; estado: 'listo' | 'ahora' | 'falta' };

function pasos(p: MiPartido): Paso[] {
  const creada = new Date(p.creada_en);
  const iso = `${creada.getFullYear()}-${String(creada.getMonth() + 1).padStart(2, '0')}-${String(creada.getDate()).padStart(2, '0')}`;
  const hora = `${String(creada.getHours()).padStart(2, '0')}:${String(creada.getMinutes()).padStart(2, '0')}`;
  const primero: Paso = { titulo: p.es_mia ? 'Reservaste la cancha' : 'Te sumaste al partido', detalle: p.es_mia ? `${iso === fechaHoy() ? 'Hoy' : diaConNumero(iso)}, ${hora}` : 'Reservó otro jugador', estado: 'listo' };
  const ultimo: Paso = { titulo: 'Cancha confirmada', detalle: 'Te llega un aviso', estado: 'falta' };
  if (estaConfirmado(p)) return [primero, { ...ultimo, detalle: p.monto_pagado > 0 && p.es_mia ? `Seña de ${pesos(p.monto_pagado)} recibida` : '¡A jugar!', estado: 'listo' }];
  if (!p.es_mia) return [primero, { titulo: 'Falta la seña', detalle: 'La paga quien reservó', estado: 'ahora' }, ultimo];
  if (p.mp_estado === 'pago_tardio') return [primero, { titulo: 'El pago llegó fuera de término', detalle: 'El club va a resolverlo con vos', estado: 'ahora' }, ultimo];
  if (p.mp_estado === 'pago_acreditado') return [primero, { titulo: 'Seña acreditada', detalle: 'El club está por confirmar', estado: 'ahora' }, ultimo];
  if (p.mp_estado === 'pre_reserva') return [primero, { titulo: 'Falta pagar la seña', detalle: p.mp_expira_en ? `Tenés hasta las ${hhmm(new Date(p.mp_expira_en).toTimeString())}` : 'Pagala para guardar el horario', estado: 'ahora' }, ultimo];
  if (p.tiene_comprobante) return [primero, { titulo: 'El club revisa tu comprobante', detalle: 'Mientras tanto, el horario es tuyo', estado: 'ahora' }, ultimo];
  return [primero, { titulo: 'Falta el comprobante de la seña', detalle: `Transferí ${pesos(p.monto_sena)} y subilo acá`, estado: 'ahora' }, ultimo];
}

function Ticket({ p }: { p: MiPartido }) {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const confirmado = estaConfirmado(p);
  const libres = lugaresLibres(p);
  const intentar = (f: () => Promise<void>) => { setError(null); void f().catch((e: unknown) => setError(mensajeError(e))); };
  const faltaComprobante = !confirmado && p.es_mia && p.metodo_pago === 'transferencia' && !p.tiene_comprobante;

  return (
    <article className="flex shrink-0 flex-col gap-3">
      <div className="overflow-hidden rounded-[24px] bg-noche-panel lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-3.5 bg-noche-azul px-5 pb-[18px] pt-5 lg:justify-between lg:p-7">
          <div className="flex flex-col gap-1.5">
            <span className="mgn-titulo text-[44px] leading-[46px]">{hhmm(p.hora_inicio)}</span>
            <span className="text-[15px] font-semibold">{diaLargo(p.fecha)}, {p.club_nombre}, {p.cancha_nombre}</span>
          </div>
          <div className="flex items-center justify-between gap-3 lg:flex-wrap">
            <div className="flex gap-1.5">{p.jugadores.slice(0, 4).map((j, i) => <Avatar key={`${j.nombre}-${i}`} nombre={j.nombre} puesto={i} size={40} className={j.estado === 'pendiente' ? 'opacity-60' : undefined} />)}</div>
            <span className="text-right text-[15px] font-bold">
              {p.cupo === null ? `Son ${p.jugadores.length}` : libres > 0 ? textoFaltan(libres) : p.jugadores.some((j) => j.estado === 'pendiente') ? 'Esperando respuesta' : 'Están los cuatro'}
            </span>
          </div>
        </div>
        <ol className="flex flex-col gap-3.5 px-5 py-[18px] lg:p-7">
          {pasos(p).map((s) => (
            <li key={s.titulo} className="flex items-center gap-3.5">
              <span className={cn('flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full text-noche-fondo', s.estado === 'listo' ? 'bg-noche-verde' : s.estado === 'ahora' ? 'bg-noche-ambar' : 'bg-noche-suave')}>
                {s.estado !== 'falta' && <Icono n={s.estado === 'listo' ? 'check' : 'reloj'} size={16} grosor={3} />}
              </span>
              <DosLineas a={s.titulo} b={s.detalle} />
            </li>
          ))}
        </ol>
        {p.mp_estado === 'pre_reserva' && p.es_mia && (
          <div className="flex px-5 pb-5 lg:col-span-2 lg:px-7 lg:pt-5"><Boton onClick={() => intentar(() => pagarConMercadoPago(p.id, p.club_id))}>Pagar {pesos(p.monto_sena)}</Boton></div>
        )}
        {faltaComprobante && <div className="px-5 pb-5 lg:col-span-2 lg:p-7 [&_.bg-noche-panel]:bg-noche-boton"><ComprobanteSena reservaId={p.id} alias={p.cbu_alias} monto={p.monto_sena} venceEn={p.mp_expira_en} /></div>}
      </div>
      {error && <TextoError>{error}</TextoError>}
      <div className="grid grid-cols-3 gap-2.5">
        <Accion n="equipo" onClick={() => navigate(`/player/armar/${p.id}`)}>Equipo</Accion>
        <Accion n="lugar" onClick={() => window.open(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.club_nombre} ${p.direccion}`)}`, '_blank', 'noopener')}>Cómo llegar</Accion>
        <Accion n="compartir" disabled={!confirmado || !p.es_mia} onClick={() => intentar(() => compartirPartido(p))}>Compartir</Accion>
      </div>
    </article>
  );
}

function Accion({ n, children, onClick, disabled }: { n: NombreIcono; children: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="flex min-h-[78px] flex-col items-center justify-center gap-2 md:min-h-[56px] md:flex-row rounded-[20px] bg-noche-panel text-[14px] font-semibold">
      <Icono n={n} size={24} className="text-noche-lima" />{children}
    </button>
  );
}

function CargarResultado({ p }: { p: MiPartido }) {
  const queryClient = useQueryClient();
  const [abierto, setAbierto] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const otros = p.jugadores.slice(0, 4).map((j) => j.nombre.split(' ')[0]).join(', ');

  async function guardar(gano: boolean) {
    setGuardando(true);
    setError(null);
    const { error: e } = await supabase.rpc('fn_cargar_resultado', { p_reserva_id: p.id, p_gano: gano });
    setGuardando(false);
    if (e) { setError(mensajeError(e)); return; }
    void queryClient.invalidateQueries({ queryKey: ['my-reservas'] });
    void queryClient.invalidateQueries({ queryKey: ['resumen-jugador'] });
  }

  return (
    <div className="flex flex-col gap-3 rounded-[20px] bg-noche-panel px-4 py-3.5">
      <div className="flex items-center gap-3">
        <DosLineas a={`${diaConNumero(p.fecha)}, ${p.club_nombre}`} b={otros} />
        {!abierto && <Boton chico onClick={() => setAbierto(true)}>Cargar</Boton>}
      </div>
      {abierto && (
        <div className="flex gap-2.5">
          <Boton tono="oscuro" chico className="flex-1" disabled={guardando} onClick={() => void guardar(false)}>Perdimos</Boton>
          <Boton chico className="flex-1" disabled={guardando} onClick={() => void guardar(true)}>Ganamos</Boton>
        </div>
      )}
      {error && <TextoError>{error}</TextoError>}
    </div>
  );
}
