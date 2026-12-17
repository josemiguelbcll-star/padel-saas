import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { useSession } from '@/features/auth';
import { rangoMesISO } from '../utils/ocurrenciasDelMes';

/**
 * Ingresos del período agrupados POR CUENTA DE TESORERÍA del club
 * (Configuración → Tesorería). Misma ventana y mismo set de fuentes que
 * `useIngresosPorMedio`, más `buffet_mesa_cobros` (abonos de mesas, 0188).
 *
 * Los cobros sin `cuenta_id` (históricos o sin default configurado) se
 * agrupan por medio de pago con etiqueta "<Medio> (sin cuenta)".
 */

export interface IngresoPorCuenta {
  /** `cuenta:{id}` o `medio:{medio}` para cobros sin cuenta. */
  clave: string;
  cuentaId: number | null;
  etiqueta: string;
  /** Tipo de la cuenta ('efectivo' | 'billetera' | 'banco' | …) si hay. */
  tipoCuenta: string | null;
  monto: number;
  count: number;
}

export interface IngresosPorCuentaMes {
  anio: number;
  mes: number;
  desde: string;
  hasta: string;
  items: IngresoPorCuenta[];
  total: number;
}

export interface FiltrosIngresosPorCuenta {
  anio: number;
  mes: number;
  desde?: string | null;
  hasta?: string | null;
  /** Filtra a una cuenta puntual (id de `cuentas`). */
  cuentaId?: number | null;
  /** Mismo filtro de medio que el EERR ('efectivo' | 'mp' | … | 'todos'). */
  medioPago?: string | null;
}

export const INGRESOS_POR_CUENTA_QUERY_KEY = (
  anio: number,
  mes: number,
  desde?: string | null,
  hasta?: string | null,
  cuentaId?: number | null,
  medioPago?: string | null,
) =>
  ['ingresos_por_cuenta', anio, mes, desde, hasta, cuentaId, medioPago] as const;

const MEDIO_LABEL_FALLBACK: Record<string, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  mp: 'Mercado Pago',
  mercado_pago: 'Mercado Pago',
  tarjeta: 'Tarjeta',
  debito: 'Tarjeta',
  credito: 'Tarjeta',
  tarjeta_debito: 'Tarjeta',
  tarjeta_credito: 'Tarjeta',
};

function normalizarMedio(m: string | null): string {
  if (!m) return 'otro';
  if (m === 'mp' || m === 'mercado_pago') return 'mp';
  if (['tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'].includes(m))
    return 'tarjeta';
  if (['efectivo', 'transferencia'].includes(m)) return m;
  return 'otro';
}

function matchMedio(medio: string | null, filtro?: string | null): boolean {
  if (!filtro || filtro === 'todos') return true;
  return normalizarMedio(medio) === normalizarMedio(filtro);
}

interface FilaCobro {
  monto: number;
  medio_pago: string | null;
  cuenta_id: number | null;
}

export function useIngresosPorCuenta(
  anioOrFiltros: number | FiltrosIngresosPorCuenta,
  mesArg?: number,
): UseQueryResult<IngresosPorCuentaMes, Error> {
  const isObj = typeof anioOrFiltros === 'object' && anioOrFiltros !== null;
  const anio = isObj ? anioOrFiltros.anio : anioOrFiltros;
  const mes = isObj ? anioOrFiltros.mes : (mesArg ?? 1);
  const desdeFiltro = isObj ? anioOrFiltros.desde : undefined;
  const hastaFiltro = isObj ? anioOrFiltros.hasta : undefined;
  const cuentaFiltro = isObj ? anioOrFiltros.cuentaId : undefined;
  const medioFiltro = isObj ? anioOrFiltros.medioPago : undefined;

  const { club } = useSession();

  // La RLS deja ver TODOS los clubes a un admin de plataforma
  // (current_user_is_plataforma_admin) → hay que filtrar club_id
  // explícito, igual que useCuentas, o el gráfico mezcla clubes.
  const filtrarClub = <Q>(q: Q): Q =>
    club?.id
      ? (q as unknown as { eq: (col: string, val: unknown) => Q }).eq(
          'club_id',
          club.id,
        )
      : q;

  return useQuery<IngresosPorCuentaMes, Error>({
    queryKey: [
      ...INGRESOS_POR_CUENTA_QUERY_KEY(
        anio,
        mes,
        desdeFiltro,
        hastaFiltro,
        cuentaFiltro,
        medioFiltro,
      ),
      club?.id,
    ],
    queryFn: async () => {
      let desdeISO: string;
      let hastaISO: string;
      let desdeDate: string;
      let hastaDate: string;

      if (desdeFiltro && hastaFiltro) {
        desdeDate = desdeFiltro;
        hastaDate = hastaFiltro;
        desdeISO = `${desdeFiltro}T00:00:00`;
        hastaISO = `${hastaFiltro}T23:59:59`;
      } else {
        const { desde, hasta } = rangoMesISO(anio, mes);
        desdeDate = desde;
        hastaDate = hasta;
        desdeISO = `${desde}T00:00:00`;
        hastaISO = `${hasta}T23:59:59`;
      }

      const [
        pagosRes,
        clasesRes,
        vpRes,
        vprRes,
        otrosIngRes,
        mesaRes,
        cuentasRes,
        ccRes,
      ] = await Promise.all([
        filtrarClub(
          supabase
            .from('reserva_pagos')
            .select('monto, medio_pago, tipo, cuenta_id')
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
        filtrarClub(
          supabase
            .from('clase_cobros')
            .select('monto, medio_pago, cuenta_id')
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
        filtrarClub(
          supabase
            .from('venta_pagos')
            .select('monto, medio_pago, cuenta_id')
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
        filtrarClub(
          supabase
            .from('venta_pagos_reversiones')
            .select('monto, medio_pago, cuenta_id')
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
        filtrarClub(
          supabase
            .from('otros_ingresos')
            .select('monto, medio_pago, cuenta_id')
            .eq('activo', true)
            .not('medio_pago', 'is', null)
            .gte('fecha', desdeDate)
            .lte('fecha', hastaDate),
        ),
        // 0188: abonos de mesas buffet — impactan cuenta en el momento.
        filtrarClub(
          supabase
            .from('buffet_mesa_cobros')
            .select('monto, medio_pago, cuenta_id')
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
        filtrarClub(supabase.from('cuentas').select('id, nombre, tipo')),
        // 0210: cobros de deuda de cuenta corriente de jugadores.
        filtrarClub(
          supabase
            .from('cuenta_corriente_movimientos')
            .select('monto, medio_pago, cuenta_id')
            .eq('tipo', 'pago')
            .eq('activo', true)
            .gte('fecha_hora', desdeISO)
            .lte('fecha_hora', hastaISO),
        ),
      ]);

      for (const r of [
        pagosRes,
        clasesRes,
        vpRes,
        vprRes,
        otrosIngRes,
        mesaRes,
        cuentasRes,
        ccRes,
      ]) {
        if (r.error) throw new Error(mapPostgrestError(r.error));
      }

      const cuentaNombre = new Map<number, { nombre: string; tipo: string | null }>();
      for (const c of (cuentasRes.data ?? []) as Array<{
        id: number;
        nombre: string;
        tipo: string | null;
      }>) {
        cuentaNombre.set(c.id, { nombre: c.nombre, tipo: c.tipo });
      }

      const filas: FilaCobro[] = [];
      for (const p of (pagosRes.data ?? []) as Array<{
        monto: number;
        medio_pago: string | null;
        tipo: string | null;
        cuenta_id: number | null;
      }>) {
        // 0210: 'cuenta_corriente' no impacta ninguna cuenta (la deuda se
        // cobró después — esos pagos vienen de cuenta_corriente_movimientos).
        if (p.medio_pago === 'cuenta_corriente') continue;
        filas.push({
          monto: (String(p.tipo) === 'reembolso' ? -1 : 1) * Number(p.monto),
          medio_pago: p.medio_pago,
          cuenta_id: p.cuenta_id,
        });
      }
      for (const c of (clasesRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: Number(c.monto), medio_pago: c.medio_pago, cuenta_id: c.cuenta_id });
      }
      for (const v of (vpRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: Number(v.monto), medio_pago: v.medio_pago, cuenta_id: v.cuenta_id });
      }
      for (const v of (vprRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: -Number(v.monto), medio_pago: v.medio_pago, cuenta_id: v.cuenta_id });
      }
      for (const i of (otrosIngRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: Number(i.monto), medio_pago: i.medio_pago, cuenta_id: i.cuenta_id });
      }
      for (const mc of (mesaRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: Number(mc.monto), medio_pago: mc.medio_pago, cuenta_id: mc.cuenta_id });
      }
      for (const m of (ccRes.data ?? []) as FilaCobro[]) {
        filas.push({ monto: Number(m.monto), medio_pago: m.medio_pago, cuenta_id: m.cuenta_id });
      }

      const acumulado = new Map<
        string,
        { cuentaId: number | null; etiqueta: string; tipoCuenta: string | null; monto: number; count: number }
      >();

      for (const f of filas) {
        if (!matchMedio(f.medio_pago, medioFiltro)) continue;
        if (cuentaFiltro != null && f.cuenta_id !== cuentaFiltro) continue;

        const medioNorm = normalizarMedio(f.medio_pago);
        let clave: string;
        let etiqueta: string;
        let tipoCuenta: string | null = null;
        let cuentaId: number | null = null;

        if (f.cuenta_id !== null && cuentaNombre.has(f.cuenta_id)) {
          const c = cuentaNombre.get(f.cuenta_id)!;
          clave = `cuenta:${f.cuenta_id}`;
          etiqueta = c.nombre;
          tipoCuenta = c.tipo;
          cuentaId = f.cuenta_id;
        } else if (f.cuenta_id !== null) {
          // Cuenta borrada (histórico): se muestra por id para no perderla.
          clave = `cuenta:${f.cuenta_id}`;
          etiqueta = `Cuenta #${f.cuenta_id}`;
          cuentaId = f.cuenta_id;
        } else {
          clave = `medio:${medioNorm}`;
          etiqueta = `${MEDIO_LABEL_FALLBACK[medioNorm] ?? 'Otro'} (sin cuenta)`;
        }

        const prev = acumulado.get(clave) ?? {
          cuentaId,
          etiqueta,
          tipoCuenta,
          monto: 0,
          count: 0,
        };
        acumulado.set(clave, {
          ...prev,
          monto: prev.monto + f.monto,
          count: prev.count + 1,
        });
      }

      const items: IngresoPorCuenta[] = Array.from(acumulado.entries())
        .map(([clave, v]) => ({ clave, ...v }))
        .filter((i) => i.monto !== 0 || i.count > 0)
        .sort((a, b) => b.monto - a.monto);

      return {
        anio,
        mes,
        desde: desdeDate,
        hasta: hastaDate,
        items,
        total: items.reduce((acc, i) => acc + i.monto, 0),
      };
    },
  });
}
