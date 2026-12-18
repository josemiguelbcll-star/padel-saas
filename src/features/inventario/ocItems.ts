import type { CondicionFiscalClub, ProductoConStock } from '@/types/database';

/**
 * Texto de la opción en los selectores de producto de las OC. Cuando el
 * catálogo tiene varios productos con el mismo nombre (ej. indumentaria
 * que solo difiere en color/talle/código) se agregan los atributos que
 * los distinguen: `Nombre · COLOR · Talle · codigo`.
 */
export function productoOpcionLabel(p: ProductoConStock): string {
  const extras = [p.color, p.talla, p.codigo].filter(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  );
  return extras.length === 0 ? p.nombre : `${p.nombre} · ${extras.join(' · ')}`;
}

export function makeUid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Cálculo del PPP por unidad según condición fiscal del club. DEBE
 * coincidir EXACTAMENTE con la lógica de fn_recibir_oc (0041) y
 * fn_corregir_oc_recepcionada (0208):
 *
 *   responsable_inscripto → ROUND(costo_por_bulto / unidades_por_bulto, 2)
 *   monotributista         → ROUND(costo_por_bulto * (1 + tasa_iva/100)
 *                                  / unidades_por_bulto, 2)
 */
export function computeCostoPpp(
  costoPorBulto: number,
  unidadesPorBulto: number,
  tasaIva: number,
  condicionFiscal: CondicionFiscalClub,
): number {
  if (condicionFiscal === 'responsable_inscripto') {
    return Math.round((costoPorBulto / unidadesPorBulto) * 100) / 100;
  }
  return Math.round(
    ((costoPorBulto * (1 + tasaIva / 100)) / unidadesPorBulto) * 100,
  ) / 100;
}

// ─────────────────────────────────────────────────────────────────────
// Estado del formulario de ítems (compartido Recibir/Corregir OC)
// ─────────────────────────────────────────────────────────────────────

export interface ItemFormState {
  uid: string;
  producto_id: number | null;
  suelta: boolean;
  cantidad_bultos: string;
  unidades_por_bulto: string;
  costo_por_bulto: string;
  /** Porcentaje 0-100 como string del input. */
  tasa_iva: string;
}

export interface ItemCalc {
  cantidad: number | null;
  costo_unitario_neto: number | null;
  subtotal_neto: number | null;
  subtotal_iva: number | null;
  subtotal_total: number | null;
  costo_unit_ppp: number | null;
  incompleto: boolean;
}

export const EMPTY_CALC: ItemCalc = {
  cantidad: null,
  costo_unitario_neto: null,
  subtotal_neto: null,
  subtotal_iva: null,
  subtotal_total: null,
  costo_unit_ppp: null,
  incompleto: true,
};

export function computeItemCalc(
  it: ItemFormState,
  condicionFiscal: CondicionFiscalClub,
): ItemCalc {
  const bultos = it.cantidad_bultos.trim() === '' ? NaN : Number(it.cantidad_bultos);
  const und = it.suelta ? 1 : it.unidades_por_bulto.trim() === '' ? NaN : Number(it.unidades_por_bulto);
  const costo = it.costo_por_bulto.trim() === '' ? NaN : Number(it.costo_por_bulto);
  const tasa = it.tasa_iva.trim() === '' ? NaN : Number(it.tasa_iva);

  const valid =
    Number.isFinite(bultos) && bultos > 0 &&
    Number.isFinite(und) && und > 0 &&
    Number.isFinite(costo) && costo >= 0 &&
    Number.isFinite(tasa) && tasa >= 0 && tasa <= 100;

  if (!valid) return EMPTY_CALC;

  const cantidad = Math.trunc(bultos * und);
  const costo_unitario_neto = Math.round((costo / und) * 100) / 100;
  const subtotal_neto = Math.round(bultos * costo * 100) / 100;
  const subtotal_iva = Math.round((subtotal_neto * tasa) / 100 * 100) / 100;
  const subtotal_total = Math.round((subtotal_neto + subtotal_iva) * 100) / 100;
  const costo_unit_ppp = computeCostoPpp(costo, und, tasa, condicionFiscal);

  return {
    cantidad,
    costo_unitario_neto,
    subtotal_neto,
    subtotal_iva,
    subtotal_total,
    costo_unit_ppp,
    incompleto: false,
  };
}
