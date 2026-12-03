import type { MedioPago } from '@/types/database';

/** Medio de pago sin la variante 'mixto' (que solo existe a nivel venta). */
export type MedioPagoSinMixto = Exclude<MedioPago, 'mixto'>;

/**
 * Deriva el medio de pago desde una cuenta del club.
 * Es la regla inversa del modelo "medio = cómo pagó, cuenta = dónde quedó":
 * al elegir una cuenta explícita, el medio se deduce de su tipo.
 * Una cuenta marcada como caja física siempre cuenta como efectivo,
 * aunque su tipo sea otro.
 */
export function mapCuentaTipoToMedio(cuenta: {
  tipo: string;
  es_caja_fisica?: boolean | null;
}): MedioPagoSinMixto {
  if (cuenta.es_caja_fisica || cuenta.tipo === 'efectivo') return 'efectivo';
  if (cuenta.tipo === 'billetera') return 'mp';
  if (cuenta.tipo === 'banco') return 'transferencia';
  return 'otro';
}
