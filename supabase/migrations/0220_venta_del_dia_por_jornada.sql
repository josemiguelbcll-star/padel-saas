-- ============================================================================
-- 0220_venta_del_dia_por_jornada.sql
-- "Venta del día" por JORNADA DE CAJA, no solo por día calendario.
--
-- Problema: una caja puede abrirse a la tarde y cerrar a la madrugada. Los
-- cobros posteriores a medianoche pertenecen al arqueo de ESA jornada
-- (turnos_caja.fecha_jornada = fecha de apertura, ver 0022), pero el dashboard
-- los contaba en el día calendario siguiente → "la venta del día no coincide"
-- con lo que muestra el arqueo.
--
-- Solución: fn_venta_jornada(p_fecha) suma los INGRESOS del libro mayor
-- (v_movimientos_cuenta_detalle, que ya trae turno_caja_id) asignando cada
-- movimiento a su jornada:
--   - con turno_caja_id → turnos_caja.fecha_jornada del turno (aunque el cobro
--     haya sido después de medianoche).
--   - sin turno (gastos, transferencias, retiros, cobros con caja cerrada)
--     → día calendario argentino del movimiento (misma regla que 0219).
--
-- Se excluyen las patas de transferencias internas: mover plata entre cuentas
-- propias no es una venta (en el neto se anulaban solas; en "ingresos" inflaban).
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION fn_venta_jornada(p_fecha DATE)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_tz CONSTANT TEXT := 'America/Argentina/Buenos_Aires';
BEGIN
  v_club_id := current_club_id();
  IF v_club_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF p_fecha IS NULL THEN
    RAISE EXCEPTION 'Indicá la fecha de la jornada.';
  END IF;

  RETURN (
    SELECT COALESCE(SUM(m.monto), 0)
    FROM (
      SELECT d.monto
      FROM public.v_movimientos_cuenta_detalle d
      LEFT JOIN public.turnos_caja tc ON tc.id = d.turno_caja_id
      WHERE d.club_id = v_club_id
        -- Transferencias entre cuentas propias no son ventas.
        AND d.origen NOT IN ('transferencia_origen', 'transferencia_destino')
        AND d.signo = 1
        AND COALESCE(
              tc.fecha_jornada,
              CASE
                WHEN d.origen IN (
                  'gasto','otro_ingreso','gasto_cuota','retiro',
                  'transferencia_origen','transferencia_destino'
                )
                  THEN d.fecha_hora::date
                ELSE (d.fecha_hora AT TIME ZONE v_tz)::date
              END
            ) = p_fecha
    ) m
  );
END;
$$;

COMMENT ON FUNCTION fn_venta_jornada(DATE) IS
  'Total de ingresos (signo +) de la JORNADA de caja p_fecha: los movimientos '
  'con turno_caja_id se asignan a turnos_caja.fecha_jornada (cubre arqueos que '
  'cruzan medianoche); los que no tienen turno caen al día calendario AR. '
  'Excluye transferencias internas. La usa el dashboard ("Venta del día"). '
  '0219: mismo bucketing AR que fn_flujo_caja.';

GRANT EXECUTE ON FUNCTION fn_venta_jornada(DATE) TO authenticated;

COMMIT;

-- ============================================================================
-- VERIFICACIÓN — correr en el SQL Editor:
--   SELECT fn_venta_jornada(CURRENT_DATE) AS venta_hoy;
-- Comparar contra Caja → Arqueos del día (los cobros de la jornada, todos los
-- medios) — ahora los cobros post-medianoche del turno cuentan en SU jornada.
-- ============================================================================
