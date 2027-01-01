import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { fechaHoy } from '@/features/reservas/utils/fechaUtils';
import { useNotificaciones, type Notificacion } from '../../hooks/useNotificaciones';
import type { Pendiente } from '../hooks/usePendientes';
import { Avatar, Boton, DosLineas, Icono, Subtitulo, TextoError, Titulo, Vacio, type NombreIcono } from '../ui';
import { diaCorto, mensajeError } from '../utils';

/** Margen para arrepentirse antes de mandar la respuesta. */
const ESPERA_MS = 4000;
/** Estos tipos ya se muestran arriba, con sus botones. */
const CON_RESPUESTA = new Set(['invitacion_reserva', 'invitacion_partido', 'solicitud_unirse', 'solicitud_amigo', 'desafio_recibido']);

interface Respuesta {
  p: Pendiente;
  aceptar: boolean;
  estado: 'esperando' | 'enviando' | 'lista';
}

export function AvisosPantalla({ pendientes }: { pendientes: Pendiente[] }) {
  const navigate = useNavigate();
  const { notificaciones, isLoading, unreadCount, marcarTodasLeidas } = useNotificaciones();
  const [respuestas, setRespuestas] = useState<Record<string, Respuesta>>({});
  const [errores, setErrores] = useState<Record<string, string>>({});
  const relojes = useRef(new Map<string, { id: number; enviar: () => void }>());

  useEffect(() => { if (unreadCount > 0) marcarTodasLeidas(); }, [unreadCount, marcarTodasLeidas]);

  // Si se va de la pantalla, la respuesta se manda igual.
  useEffect(() => {
    const activos = relojes.current;
    return () => { activos.forEach(({ id, enviar }) => { window.clearTimeout(id); enviar(); }); activos.clear(); };
  }, []);

  const quitar = useCallback((clave: string) => setRespuestas((r) => { const n = { ...r }; delete n[clave]; return n; }), []);

  const responder = useCallback((p: Pendiente, aceptar: boolean) => {
    const enviar = () => {
      relojes.current.delete(p.clave);
      setRespuestas((r) => ({ ...r, [p.clave]: { p, aceptar, estado: 'enviando' } }));
      p.responder(aceptar)
        .then(() => setRespuestas((r) => ({ ...r, [p.clave]: { p, aceptar, estado: 'lista' } })))
        .catch((e: unknown) => { quitar(p.clave); setErrores((x) => ({ ...x, [p.clave]: mensajeError(e) })); });
    };
    setErrores((x) => { const n = { ...x }; delete n[p.clave]; return n; });
    setRespuestas((r) => ({ ...r, [p.clave]: { p, aceptar, estado: 'esperando' } }));
    relojes.current.set(p.clave, { id: window.setTimeout(enviar, ESPERA_MS), enviar });
  }, [quitar]);

  const deshacer = (clave: string) => {
    window.clearTimeout(relojes.current.get(clave)?.id);
    relojes.current.delete(clave);
    quitar(clave);
  };

  const claves = new Set(pendientes.map((p) => p.clave));
  const arriba: Pendiente[] = [...pendientes, ...Object.values(respuestas).filter((r) => !claves.has(r.p.clave)).map((r) => r.p)];
  const leidos = notificaciones.filter((n) => !CON_RESPUESTA.has(n.tipo));

  return (
    <div className="mgn-desliza mgn-lados flex flex-1 flex-col gap-[26px] pb-6 pt-6 md:pb-12 md:pt-8" style={{ marginTop: 'env(safe-area-inset-top)' }}>
      <Titulo size={30}>Avisos</Titulo>
      <div className={cn('contents', arriba.length > 0 && leidos.length > 0 ? 'md:grid md:grid-cols-2 md:items-start md:gap-12' : 'md:block md:max-w-[680px]')}>
      {arriba.length > 0 && (
        <section className="flex flex-col gap-3">
          <Subtitulo>Para responder</Subtitulo>
          {arriba.map((p) => {
            const r = respuestas[p.clave];
            return r ? (
              <div key={p.clave} role="status" className="flex min-h-[72px] items-center gap-3.5 rounded-[20px] bg-noche-panel px-4 py-3">
                <Avatar nombre={p.nombre} foto={p.foto} size={40} />
                <DosLineas a={p.titulo} b={r.aceptar ? p.aceptado : 'Le avisamos que no'} />
                {r.estado === 'esperando' && <button type="button" onClick={() => deshacer(p.clave)} className="min-h-[44px] text-[15px] font-bold text-noche-lima">Deshacer</button>}
              </div>
            ) : (
              <article key={p.clave} className="flex flex-col gap-3.5 rounded-[20px] bg-noche-panel p-4">
                <div className="flex items-center gap-3.5"><Avatar nombre={p.nombre} foto={p.foto} size={48} /><DosLineas a={<span className="text-[17px]">{p.titulo}</span>} b={p.detalle} /></div>
                {errores[p.clave] && <TextoError>{errores[p.clave]}</TextoError>}
                <div className="grid grid-cols-2 gap-2.5">
                  <Boton chico tono="oscuro" className="min-h-[48px] text-[16px]" onClick={() => responder(p, false)}>Ahora no</Boton>
                  <Boton chico className="min-h-[48px] text-[16px]" onClick={() => responder(p, true)}>Aceptar</Boton>
                </div>
              </article>
            );
          })}
        </section>
      )}
      {leidos.length > 0 && (
        <section className="flex flex-col gap-3.5">
          <Subtitulo>Recientes</Subtitulo>
          {leidos.map((n) => <Leido key={n.id} n={n} onAbrir={() => navigate(destino(n))} />)}
        </section>
      )}
      {!isLoading && arriba.length === 0 && leidos.length === 0 && (
        <Vacio titulo="Estás al día" texto="Acá vas a ver invitaciones, pedidos y novedades de tus turnos." />
      )}
      </div>
    </div>
  );
}

function aspecto(tipo: string): { icono: NombreIcono; color: string } {
  if (tipo === 'reserva_pre_reserva_expirada' || tipo.endsWith('rechazada') || tipo.endsWith('rechazado')) return { icono: 'cruz', color: 'var(--mgn-alerta)' };
  if (tipo === 'invitacion_aceptada' || tipo === 'amistad_aceptada') return { icono: 'persona', color: '#8fd9ff' };
  if (tipo === 'noticia_club' || tipo === 'general') return { icono: 'campana', color: 'var(--mgn-lima)' };
  if (tipo === 'recordatorio_turno' || tipo === 'reserva_pago_recibido') return { icono: 'reloj', color: 'var(--mgn-ambar)' };
  return { icono: 'check', color: 'var(--mgn-verde)' };
}

function destino(n: Notificacion): string {
  if (n.tipo === 'noticia_club') return '/player';
  if (n.tipo === 'amistad_aceptada' || n.tipo === 'desafio_rechazado') return '/player/perfil';
  return '/player/partidos';
}

function Leido({ n, onAbrir }: { n: Notificacion; onAbrir: () => void }) {
  const { icono, color } = aspecto(n.tipo);
  const f = new Date(n.fecha);
  const iso = `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}`;
  const corto = diaCorto(iso);
  const sinEmoji = n.titulo.replace(/\p{Extended_Pictographic}\uFE0F?/gu, '').trim();
  return (
    <button type="button" onClick={onAbrir} className="flex min-h-[60px] w-full items-center gap-3.5 text-left">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-noche-fondo" style={{ background: color }}><Icono n={icono} /></span>
      <DosLineas a={sinEmoji} b={n.mensaje} />
      <span className="shrink-0 text-[13px] text-noche-tenue">
        {iso === fechaHoy() ? `${String(f.getHours()).padStart(2, '0')}:${String(f.getMinutes()).padStart(2, '0')}` : `${corto.nombre} ${corto.numero}`}
      </span>
    </button>
  );
}
