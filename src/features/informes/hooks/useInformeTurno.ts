import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';
import { useSession } from '@/features/auth';
import type { TurnoCaja } from '@/types/database';
import {
  agruparCobrosPorMedio,
  calcularArqueoTurno,
  type ArqueoCalculado,
  type CobroTurno,
  type IngresoPorMedioInforme,
  type ProductoVendido,
  type TotalesUnidad,
} from '../utils/informeTurno';
import { fetchCobrosInforme } from './fetchCobrosInforme';
import { fetchDetalleVentas } from './fetchDetalleVentas';

export interface InformeTurnoData {
  turno: TurnoCaja;
  /** Usuario responsable de los "cobros del turno" (vendedor_id en
   *  modalidad por_vendedor; usuario_apertura en por_dia). */
  responsableId: string;
  responsableNombre: string;
  /** Ventana del turno en ISO (abierta_en → cerrada_en ?? ahora). */
  ventanaDesde: string;
  ventanaHasta: string;
  /** Todos los cobros registrados por el responsable en la ventana. */
  cobros: CobroTurno[];
  porMedio: { items: IngresoPorMedioInforme[]; total: number };
  unidades: TotalesUnidad;
  topProductos: ProductoVendido[];
  arqueo: ArqueoCalculado;
}

export const INFORME_TURNO_QUERY_KEY = (turnoId: number | null) =>
  ['informes', 'turno', turnoId] as const;

const AHORA_ISO = () => new Date().toISOString();

/**
 * Informe de una jornada de caja (`turnos_caja`). Devuelve:
 *
 *  - `cobros`: todo lo registrado por el responsable del turno
 *    (`vendedor_id` ?? `usuario_apertura`) dentro de la ventana
 *    abierta_en → cerrada_en, en TODOS los medios de pago.
 *  - `unidades`: desglose Canchas/Clases/Buffet/Shop respetando la
 *    regla de oro (alquiler→canchas, consumo→su linea, clase→clases,
 *    mostrador→su linea).
 *  - `arqueo`: esperado/contado/diferencia de la caja (TODOS los
 *    cobros en efectivo del cajón, no solo los del responsable — en
 *    modalidad por_dia el cajón es compartido).
 */
export function useInformeTurno(
  turnoCajaId: number | null,
): UseQueryResult<InformeTurnoData | null, Error> {
  const { club, user } = useSession();

  return useQuery<InformeTurnoData | null, Error>({
    queryKey: INFORME_TURNO_QUERY_KEY(turnoCajaId),
    enabled: turnoCajaId !== null && !!club && !!user,
    queryFn: async () => {
      if (!club || !user || turnoCajaId === null) return null;

      // ── 1. La jornada ────────────────────────────────────────────
      const { data: turnoRaw, error: turnoErr } = await supabase
        .from('turnos_caja')
        .select('*')
        .eq('id', turnoCajaId)
        .eq('club_id', club.id)
        .maybeSingle();
      if (turnoErr) throw new Error(mapPostgrestError(turnoErr));
      if (!turnoRaw) return null;
      const turno = turnoRaw as TurnoCaja;

      const responsableId = turno.vendedor_id ?? turno.usuario_apertura;
      const ventanaDesde = turno.abierta_en;
      const ventanaHasta = turno.cerrada_en ?? AHORA_ISO();

      // ── 2. Nombre del responsable ────────────────────────────────
      const { data: usuarioRaw } = await supabase
        .from('usuarios')
        .select('id, nombre, email')
        .eq('id', responsableId)
        .maybeSingle();
      const responsableNombre =
        (
          usuarioRaw as { nombre?: string | null; email?: string | null } | null
        )?.nombre?.trim() ||
        (usuarioRaw as { email?: string | null } | null)?.email ||
        'Usuario';

      // ── 3. Cobros DE LA JORNADA (atribución por arqueo) ──────────
      // turno_caja_id = este turno (cajón) OR sin turno + fecha_hora en
      // la ventana (otros medios cobrados durante el turno). Las
      // jornadas no se solapan → cada cobro cae en una sola.
      const raw = await fetchCobrosInforme({
        desdeISO: ventanaDesde,
        hastaISO: ventanaHasta,
        usuarioId: null,
        turnoAtribucion: {
          turnoCajaId: turnoCajaId,
          desdeISO: ventanaDesde,
          hastaISO: ventanaHasta,
        },
      });
      const { cobros, pagosReserva, cobrosClase } = raw;

      // ── 4. Unidades de negocio + top productos ───────────────────
      const { unidades, topProductos } = await fetchDetalleVentas({
        pagosReserva,
        cobrosClase,
        ventaIds: raw.ventaIds,
        mesaCobros: raw.mesaCobros,
        pagosVenta: raw.pagosVenta,
      });

      // ── 5. Arqueo de la caja — paridad con fn_cerrar_caja (0183) ──
      // Mismas fuentes; el filtro por cuenta es_caja_fisica se aplica
      // client-side (los volúmenes por turno son chicos).
      const { data: cuentasCajaRaw, error: cuentasErr } = await supabase
        .from('cuentas')
        .select('id')
        .eq('club_id', club.id)
        .eq('es_caja_fisica', true)
        .eq('activa', true);
      if (cuentasErr) throw new Error(mapPostgrestError(cuentasErr));
      const cajaIdSet = new Set(
        ((cuentasCajaRaw ?? []) as Array<{ id: number }>).map((c) => c.id),
      );
      const enCaja = (cuentaId: number | null) =>
        cuentaId !== null && cajaIdSet.has(cuentaId);

      const [
        efPagosRes,
        efClasesRes,
        efVpRes,
        efMesaRes,
        movsRes,
        oiRes,
        gasRes,
        gcRes,
        transRes,
        ccRes,
      ] = await Promise.all([
        supabase
          .from('reserva_pagos')
          .select('monto, tipo, cuenta_id')
          .eq('turno_caja_id', turnoCajaId),
        supabase
          .from('clase_cobros')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId),
        supabase
          .from('venta_pagos')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId),
        // 0188: abonos de mesas buffet — entran al cajón en el momento.
        supabase
          .from('buffet_mesa_cobros')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId),
        supabase
          .from('caja_movimientos_manuales')
          .select('tipo, monto')
          .eq('turno_caja_id', turnoCajaId),
        supabase
          .from('otros_ingresos')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId)
          .eq('activo', true),
        supabase
          .from('gastos')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId)
          .eq('activo', true),
        supabase
          .from('gasto_cuotas')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId),
        supabase
          .from('transferencias')
          .select('monto, cuenta_origen_id, cuenta_destino_id')
          .eq('turno_caja_id', turnoCajaId),
        // 0210: pagos de cuenta corriente de jugadores que entraron al cajón.
        supabase
          .from('cuenta_corriente_movimientos')
          .select('monto, cuenta_id')
          .eq('turno_caja_id', turnoCajaId)
          .eq('tipo', 'pago')
          .eq('activo', true),
      ]);
      for (const r of [
        efPagosRes,
        efClasesRes,
        efVpRes,
        efMesaRes,
        movsRes,
        oiRes,
        gasRes,
        gcRes,
        transRes,
        ccRes,
      ]) {
        if (r.error) throw new Error(mapPostgrestError(r.error));
      }

      // Fallback venta_pagos → ventas (mismo criterio que useResumenCajaAbierta).
      const filasVentas =
        efVpRes.data !== null && efVpRes.data !== undefined
          ? ((efVpRes.data as Array<{
              monto: number;
              cuenta_id: number | null;
            }>).filter((v) => enCaja(v.cuenta_id)))
          : null;
      let ventaPagosEfectivo: Array<{ monto: number }>;
      if (filasVentas !== null) {
        ventaPagosEfectivo = filasVentas.map((v) => ({ monto: Number(v.monto) }));
      } else {
        const { data: vRes2 } = await supabase
          .from('ventas')
          .select('monto_total, cuenta_id')
          .eq('turno_caja_id', turnoCajaId);
        ventaPagosEfectivo = (
          ((vRes2 ?? []) as Array<{
            monto_total: number;
            cuenta_id: number | null;
          }>).filter((v) => enCaja(v.cuenta_id))
        ).map((v) => ({ monto: Number(v.monto_total) }));
      }

      // Abonos de mesas con cuenta caja física → suman a cobrosVentas
      // (misma regla que fn_cerrar_caja).
      ventaPagosEfectivo = ventaPagosEfectivo.concat(
        ((efMesaRes.data ?? []) as Array<{
          monto: number;
          cuenta_id: number | null;
        }>)
          .filter((c) => enCaja(c.cuenta_id))
          .map((c) => ({ monto: Number(c.monto) })),
      );

      const suma = (rows: Array<{ monto: number }> | null) =>
        (rows ?? []).reduce((acc, r) => acc + Number(r.monto), 0);

      // Transferencias netas sobre la caja física (misma lógica que
      // fn_cerrar_caja: entra lo que llega A caja, sale lo que sale DE caja).
      const transferenciasNeto = (
        (transRes.data ?? []) as Array<{
          monto: number;
          cuenta_origen_id: number | null;
          cuenta_destino_id: number | null;
        }>
      ).reduce(
        (acc, t) =>
          acc +
          (enCaja(t.cuenta_destino_id) ? Number(t.monto) : 0) -
          (enCaja(t.cuenta_origen_id) ? Number(t.monto) : 0),
        0,
      );

      const arqueo = calcularArqueoTurno({
        montoApertura: Number(turno.monto_apertura),
        pagosEfectivo: (
          (efPagosRes.data ?? []) as Array<{
            monto: number;
            tipo: string;
            cuenta_id: number | null;
          }>
        ).filter((p) => enCaja(p.cuenta_id)),
        cobrosClaseEfectivo: (
          (efClasesRes.data ?? []) as Array<{
            monto: number;
            cuenta_id: number | null;
          }>
        ).filter((c) => enCaja(c.cuenta_id)),
        cobrosCuentaCorrienteEfectivo: (
          (ccRes.data ?? []) as Array<{
            monto: number;
            cuenta_id: number | null;
          }>
        ).filter((c) => enCaja(c.cuenta_id)),
        ventaPagosEfectivo,
        manuales: (movsRes.data ?? []) as Array<{
          tipo:
            | 'retiro'
            | 'pago_proveedor'
            | 'ajuste_positivo'
            | 'ajuste_negativo';
          monto: number;
        }>,
        otrosIngresos: suma(
          ((oiRes.data ?? []) as Array<{
            monto: number;
            cuenta_id: number | null;
          }>).filter((r) => enCaja(r.cuenta_id)),
        ),
        gastos: suma(
          ((gasRes.data ?? []) as Array<{
            monto: number;
            cuenta_id: number | null;
          }>).filter((r) => enCaja(r.cuenta_id)),
        ),
        cuotas: suma(
          ((gcRes.data ?? []) as Array<{
            monto: number;
            cuenta_id: number | null;
          }>).filter((r) => enCaja(r.cuenta_id)),
        ),
        transferenciasNeto,
        efectivoContado:
          turno.efectivo_contado === null
            ? null
            : Number(turno.efectivo_contado),
        diferenciaGuardada:
          turno.diferencia === null ? null : Number(turno.diferencia),
      });

      const { items, total } = agruparCobrosPorMedio(cobros);

      return {
        turno,
        responsableId,
        responsableNombre,
        ventanaDesde,
        ventanaHasta,
        cobros,
        porMedio: { items, total },
        unidades,
        topProductos,
        arqueo,
      };
    },
  });
}
