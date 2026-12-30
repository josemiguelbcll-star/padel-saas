import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * `state` del OAuth de Mercado Pago firmado por el servidor.
 *
 * Sin firma, cualquiera podía armar un `state` con el club_id de otro club y
 * dejar su propia cuenta de Mercado Pago cobrando las señas de ese club.
 */
const VIGENCIA_MS = 15 * 60 * 1000;

interface OauthState {
  club_id: number;
  origin: string;
  exp: number;
}

function firmar(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(`mp-oauth-state:${payload}`).digest('base64url');
}

export function crearStateMp(clubId: number, origin: string, secret: string): string {
  const data: OauthState = { club_id: clubId, origin, exp: Date.now() + VIGENCIA_MS };
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${payload}.${firmar(payload, secret)}`;
}

/** Devuelve los datos solo si la firma es válida y no venció. */
export function leerStateMp(state: string, secret: string): OauthState | null {
  const [payload, firma] = state.split('.');
  if (!payload || !firma) return null;
  const esperada = Buffer.from(firmar(payload, secret));
  const recibida = Buffer.from(firma);
  if (esperada.length !== recibida.length || !timingSafeEqual(esperada, recibida)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as OauthState;
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}
