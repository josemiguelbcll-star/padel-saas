import { Capacitor } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { supabase } from '@/lib/supabase';

const nativa = () => Capacitor.isNativePlatform();
const BASE = 'https://matchogo.vercel.app';

async function token(): Promise<string> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Iniciá sesión para pagar la seña.');
  return session.access_token;
}

/** Abre Mercado Pago. La confirmación llega después, por webhook. */
export async function pagarConMercadoPago(reservaId: number, clubId: number): Promise<void> {
  const res = await fetch(`${nativa() ? BASE : ''}/api/create-preference`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}` },
    body: JSON.stringify({ reserva_id: reservaId, club_id: clubId, origin_url: nativa() ? BASE : window.location.origin }),
  });
  const data = (await res.json()) as { init_point?: string; error?: string };
  if (!data.init_point) throw new Error(data.error ?? 'No pudimos abrir Mercado Pago. Probá de nuevo.');
  if (nativa()) await Browser.open({ url: data.init_point, windowName: '_self' });
  else window.location.href = data.init_point;
}

/** Push y mail al club. Si falla, la reserva ya está hecha igual. */
export async function avisarAlClub(reservaId: number): Promise<void> {
  try {
    await fetch(`${nativa() ? BASE : ''}/api/notify-club-reserva`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await token()}` },
      body: JSON.stringify({ reserva_id: reservaId, evento: 'pre_reserva' }),
    });
  } catch (err) {
    console.warn('[avisarAlClub]', err);
  }
}
