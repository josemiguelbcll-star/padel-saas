-- ============================================================================
-- 0219_fn_flujo_caja_fix_origenes_instante.sql
-- Fix: fn_flujo_caja agrupaba por día UTC los orígenes que NO estaban en su
-- lista hardcodeada de "instantes". La lista de 0061 decía
--   ('reserva_pago','clase_cobro','venta','caja_manual')
-- pero los orígenes reales del ledger (v_movimientos_cuenta, 0210) son:
--   reserva_pago, clase_cobro, venta_pago, mesa_cobro, venta_reversion,
--   gasto, otro_ingreso, gasto_cuota, retiro, caja_manual,
--   transferencia_origen, transferencia_destino, cuenta_corriente
-- 'venta' ni siquiera existe → TODOS los cobros de buffet (venta_pago),
-- abonos/cobros de mesa (mesa_cobro) y pagos de cuenta corriente caían en el
-- ELSE y se agrupaban por m.fecha::date = día UTC. Un cobro a las 22:00 ART
-- (01:00 UTC del día siguiente) se computaba "mañana" en el dashboard y
-- "hoy" en Movimientos de cuentas → "la venta del día no coincide".
--
-- Fix: la lista de orígenes-instante se reemplaza por la lista de orígenes
-- fecha-calendario (los que guardan DATE→medianoche UTC y deben leerse tal
-- cual). Todo lo demás es un instante real y se bucketa en AR.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION fn_flujo_caja(
  p_desde DATE,
  p_hasta DATE,
  p_granularidad TEXT,
  p_cuenta_id BIGINT DEFAULT NULL
)
RETURNS TABLE (
  periodo DATE,
  ingresos NUMERIC,
  egresos NUMERIC,
  neto NUMERIC,
  saldo_apertura NUMERIC,
  saldo_cierre NUMERIC
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_tz CONSTANT TEXT := 'America/Argentina/Buenos_Aires';
  v_step INTERVAL;
  v_desde_efectivo DATE;     -- inicio del primer período (alineado a date_trunc)
  v_hasta_excl DATE;         -- inicio del período SIGUIENTE al último (cota sup. excl.)
BEGIN
  v_club_id := current_club_id();
  IF v_club_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF p_desde IS NULL OR p_hasta IS NULL THEN
    RAISE EXCEPTION 'Indicá el rango de fechas (desde y hasta).';
  END IF;
  IF p_hasta < p_desde THEN
    RAISE EXCEPTION 'La fecha "hasta" no puede ser anterior a "desde".';
  END IF;
  IF p_granularidad IS NULL OR p_granularidad NOT IN ('day','week','month') THEN
    RAISE EXCEPTION 'Granularidad inválida (esperado: day, week o month).';
  END IF;

  v_step := CASE p_granularidad
    WHEN 'day'   THEN INTERVAL '1 day'
    WHEN 'week'  THEN INTERVAL '1 week'
    WHEN 'month' THEN INTERVAL '1 month'
  END;

  -- Alineación a períodos naturales (date_trunc: semana = lunes ISO).
  v_desde_efectivo := date_trunc(p_granularidad, p_desde::timestamp)::date;
  v_hasta_excl     := (date_trunc(p_granularidad, p_hasta::timestamp) + v_step)::date;

  RETURN QUERY
  WITH mov AS (
    -- Día local AR por origen. Los orígenes-calendario guardan la fecha como
    -- DATE→medianoche UTC (gasto.fecha_pago, transferencia.fecha, etc.): para
    -- ellos ::date UTC ES la fecha correcta. Todo lo demás es un instante
    -- real (fecha_hora) y se convierte a día local argentino — si no, los
    -- cobros después de las 21:00 ART caían al día siguiente (bug 0219).
    SELECT
      CASE
        WHEN m.origen IN (
          'gasto','otro_ingreso','gasto_cuota','retiro',
          'transferencia_origen','transferencia_destino'
        )
          THEN m.fecha::date
        ELSE (m.fecha AT TIME ZONE v_tz)::date
      END                                   AS dia,
      m.signo,
      m.monto
    FROM v_movimientos_cuenta m
    WHERE m.club_id = v_club_id
      AND (p_cuenta_id IS NULL OR m.cuenta_id = p_cuenta_id)
  ),
  apertura AS (
    -- saldo_inicial de las cuentas en alcance + Σ movimientos ANTERIORES a la
    -- ventana. = v_cuentas_saldo cortado a v_desde_efectivo.
    SELECT
      (SELECT COALESCE(SUM(c.saldo_inicial), 0)
         FROM cuentas c
        WHERE c.club_id = v_club_id
          AND (p_cuenta_id IS NULL OR c.id = p_cuenta_id))
      + COALESCE(SUM(CASE WHEN mov.dia < v_desde_efectivo
                          THEN mov.signo * mov.monto ELSE 0 END), 0) AS saldo0
    FROM mov
  ),
  bucket AS (
    -- Ingresos/egresos por período (solo lo que cae DENTRO de la ventana).
    SELECT
      date_trunc(p_granularidad, mov.dia::timestamp)::date AS periodo,
      SUM(CASE WHEN mov.signo =  1 THEN mov.monto ELSE 0 END) AS ingresos,
      SUM(CASE WHEN mov.signo = -1 THEN mov.monto ELSE 0 END) AS egresos
    FROM mov
    WHERE mov.dia >= v_desde_efectivo
      AND mov.dia <  v_hasta_excl
    GROUP BY 1
  ),
  serie AS (
    -- Todos los períodos del rango, aunque no tengan movimientos (curva continua).
    SELECT gs::date AS periodo
    FROM generate_series(
      v_desde_efectivo::timestamp,
      date_trunc(p_granularidad, p_hasta::timestamp),
      v_step
    ) gs
  ),
  combinado AS (
    SELECT
      s.periodo,
      COALESCE(b.ingresos, 0) AS ingresos,
      COALESCE(b.egresos, 0)  AS egresos,
      COALESCE(b.ingresos, 0) - COALESCE(b.egresos, 0) AS neto
    FROM serie s
    LEFT JOIN bucket b ON b.periodo = s.periodo
  )
  SELECT
    c.periodo,
    c.ingresos,
    c.egresos,
    c.neto,
    -- apertura del período = saldo0 + Σ netos de los períodos ANTERIORES.
    (a.saldo0 + COALESCE(
        SUM(c.neto) OVER (ORDER BY c.periodo ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
      0))                                                          AS saldo_apertura,
    -- cierre del período = saldo0 + Σ netos HASTA este período (running).
    (a.saldo0 +
        SUM(c.neto) OVER (ORDER BY c.periodo ROWS UNBOUNDED PRECEDING)) AS saldo_cierre
  FROM combinado c
  CROSS JOIN apertura a
  ORDER BY c.periodo;
END;
$$;

COMMENT ON FUNCTION fn_flujo_caja(DATE, DATE, TEXT, BIGINT) IS
  'Flujo de caja PERCIBIDO por período (day/week/month, semana ISO) derivado de
   v_movimientos_cuenta. Devuelve (periodo, ingresos, egresos, neto,
   saldo_apertura, saldo_cierre). saldo_apertura del 1er período = saldo_inicial
   de las cuentas + Σ movimientos previos (= v_cuentas_saldo a esa fecha, fuente
   única). p_cuenta_id NULL = agregado del club (transferencias internas se
   anulan); con id = esa cuenta. 0219: día local AR para TODOS los orígenes-
   instante (antes venta_pago/mesa_cobro/cuenta_corriente bucketeaban en UTC y
   los cobros nocturnos caían al día siguiente). SECURITY INVOKER → RLS por
   club. Solo lectura.';

GRANT EXECUTE ON FUNCTION fn_flujo_caja(DATE, DATE, TEXT, BIGINT) TO authenticated;

COMMIT;

-- ============================================================================
-- VERIFICACIÓN POST-MIGRACIÓN — correr en el SQL Editor:
--   SELECT periodo, ingresos, egresos, neto
--   FROM fn_flujo_caja(CURRENT_DATE - 7, CURRENT_DATE, 'day')
--   ORDER BY periodo;
-- Comparar `ingresos` de hoy contra los ingresos del día en
-- Caja → Movimientos de cuentas (deben coincidir salvo neto≠ingresos por
-- egresos del día).
-- ============================================================================
