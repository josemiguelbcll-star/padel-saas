import { Capacitor } from '@capacitor/core';
import { supabase } from '@/lib/supabase';
import type { MiPartido } from './hooks/useMisPartidos';
import { diaConNumero, hhmm } from './utils';

/** Comparte el turno con un link que cualquiera puede abrir y aceptar. */
export async function compartirPartido(p: MiPartido): Promise<void> {
  const base = Capacitor.isNativePlatform() ? 'https://matchogo.vercel.app' : window.location.origin;
  const { data, error } = await supabase.rpc('fn_link_invitacion_reserva', { p_reserva_id: p.id });
  if (error) throw new Error(error.message);
  const url = `${base}/player/invitacion/${String(data)}`;
  const texto = `Jugamos el ${diaConNumero(p.fecha).toLowerCase()} a las ${hhmm(p.hora_inicio)} en ${p.club_nombre}. ¿Venís?`;
  if (navigator.share) {
    try {
      await navigator.share({ text: texto, url });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) throw e;
    }
    return;
  }
  window.open(`https://wa.me/?text=${encodeURIComponent(`${texto} ${url}`)}`, '_blank', 'noopener');
}
