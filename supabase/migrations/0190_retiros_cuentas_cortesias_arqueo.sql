-- ============================================================================
-- 0190 — Retiros en cuentas, cortesías en EERR, salida de efectivo al arqueo
--
--   1. Cortesías: el costo_total de cada cortesía suma a
--      costos_directos (costo de mercadería) del EERR en su fecha.
--   2. Retiros: con cuenta_id restan del saldo de esa cuenta — nueva rama
--      'retiro' en v_movimientos_cuenta y v_movimientos_cuenta_detalle_
--      sin_reversion (se ve en Tesorería / Movimientos de cuentas).
--   3. Arqueo unificado: fn_cerrar_caja acepta qué pasa con el efectivo
--      contado — 'pasa' (default), 'retiro' (sale del club → tabla retiros
--      con cuenta = caja física) o 'deposito' (transferencia caja→cuenta).
--      Se guarda en turnos_caja.salida_efectivo*.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. fn_obtener_resumen_financiero — + costo de cortesías en costos_directos
--    (mismo cuerpo que 0187 + v_cortesias_costo)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_obtener_resumen_financiero(
  p_anio integer DEFAULT NULL,
  p_mes integer DEFAULT NULL,
  p_desde date DEFAULT NULL,
  p_hasta date DEFAULT NULL,
  p_medio_pago varchar DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
DECLARE
  v_club_id bigint;
  v_usuario_id uuid;
  v_desde date;
  v_hasta date;
  v_desde_iso timestamp;
  v_hasta_iso timestamp;
  v_ingreso_canchas numeric := 0;
  v_ingreso_clases numeric := 0;
  v_ventas_buffet_ingreso numeric := 0;
  v_ventas_shop_ingreso numeric := 0;
  v_consumos_buffet_ingreso numeric := 0;
  v_consumos_shop_ingreso numeric := 0;
  v_ingreso_buffet numeric := 0;
  v_ingreso_shop numeric := 0;
  v_ventas_buffet_costo numeric := 0;
  v_ventas_shop_costo numeric := 0;
  v_consumos_buffet_costo numeric := 0;
  v_consumos_shop_costo numeric := 0;
  v_costo_buffet numeric := 0;
  v_costo_shop numeric := 0;
  v_costos_directos numeric := 0;
  v_cortesias_costo numeric := 0;
  v_ingresos_total numeric := 0;
  v_gastos_operativos numeric := 0;
  v_gastos_estructura numeric := 0;
  v_gastos_financieros numeric := 0;
  v_gastos_otros numeric := 0;
  v_compras_mercaderia numeric := 0;
  v_gastos_total numeric := 0;
  v_financial_income numeric := 0;
  v_net_financial_result numeric := 0;
  v_resultado_neto numeric := 0;
  v_margen_bruto numeric := 0;
  v_resultado_operativo numeric := 0;
  v_margen_porcentaje numeric := 0;
  -- 0187: líneas post-resultado-neto
  v_otros_ingresos_arqueo numeric := 0;
  v_retiros_total numeric := 0;
  v_resultado_final numeric := 0;
  v_json_ingresos_por_unidad json;
  v_json_costos_por_linea json;
  v_json_top_gastos json;
  v_json_movimientos json;
  v_json_ingresos_diarios json;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  -- Resolver rango de fechas
  IF p_desde IS NOT NULL AND p_hasta IS NOT NULL THEN
    v_desde := p_desde;
    v_hasta := p_hasta;
  ELSIF p_anio IS NOT NULL AND p_mes IS NOT NULL THEN
    v_desde := (p_anio || '-' || LPAD(p_mes::text, 2, '0') || '-01')::date;
    v_hasta := (v_desde + interval '1 month' - interval '1 day')::date;
  ELSE
    v_desde := (EXTRACT(YEAR FROM CURRENT_DATE)::text || '-' || LPAD(EXTRACT(MONTH FROM CURRENT_DATE)::text, 2, '0') || '-01')::date;
    v_hasta := (v_desde + interval '1 month' - interval '1 day')::date;
  END IF;

  v_desde_iso := (v_desde::text || ' 00:00:00')::timestamp;
  v_hasta_iso := (v_hasta::text || ' 23:59:59')::timestamp;

  -- 1. Ingresos por alquiler de canchas
  SELECT COALESCE(SUM(CASE WHEN tipo = 'reembolso' THEN -monto_alquiler ELSE monto_alquiler END), 0)
  INTO v_ingreso_canchas
  FROM reserva_pagos
  WHERE club_id = v_club_id
    AND fecha_hora >= v_desde_iso AND fecha_hora <= v_hasta_iso
    AND (
      p_medio_pago IS NULL
      OR medio_pago = p_medio_pago
      OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
      OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
    );

  -- 2. Ingresos por clases / escuela
  SELECT COALESCE(SUM(monto), 0)
  INTO v_ingreso_clases
  FROM clase_cobros
  WHERE club_id = v_club_id
    AND fecha_hora >= v_desde_iso AND fecha_hora <= v_hasta_iso
    AND (
      p_medio_pago IS NULL
      OR medio_pago = p_medio_pago
      OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
      OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
    );

  -- 3. Ventas de mostrador (buffet y shop)
  SELECT
    COALESCE(SUM(CASE WHEN vi.linea = 'buffet' THEN vi.precio_unitario * vi.cantidad ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN vi.linea = 'shop' THEN vi.precio_unitario * vi.cantidad ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN vi.linea = 'buffet' THEN COALESCE(vi.costo_unitario, 0) * vi.cantidad ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN vi.linea = 'shop' THEN COALESCE(vi.costo_unitario, 0) * vi.cantidad ELSE 0 END), 0)
  INTO v_ventas_buffet_ingreso, v_ventas_shop_ingreso, v_ventas_buffet_costo, v_ventas_shop_costo
  FROM venta_items vi
  JOIN ventas v ON vi.venta_id = v.id
  WHERE v.club_id = v_club_id AND v.activa = TRUE
    AND v.fecha_hora >= v_desde_iso AND v.fecha_hora <= v_hasta_iso
    AND (
      p_medio_pago IS NULL
      OR EXISTS (
        SELECT 1 FROM venta_pagos vp
        WHERE vp.venta_id = v.id
          AND (
            vp.medio_pago = p_medio_pago
            OR (p_medio_pago IN ('mp', 'mercado_pago') AND vp.medio_pago IN ('mp', 'mercado_pago'))
            OR (p_medio_pago = 'tarjeta' AND vp.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
          )
      )
      OR (
        v.medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND v.medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND v.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    );

  -- 4. Consumos de turnos cobrados
  WITH candidatos AS (
    SELECT DISTINCT rp.reserva_id
    FROM reserva_pagos rp
    WHERE rp.club_id = v_club_id AND rp.monto_consumo > 0
      AND rp.fecha_hora >= v_desde_iso AND rp.fecha_hora <= v_hasta_iso
      AND (
        p_medio_pago IS NULL
        OR rp.medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND rp.medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND rp.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
  ),
  ya_contados AS (
    SELECT DISTINCT rp.reserva_id
    FROM reserva_pagos rp
    WHERE rp.club_id = v_club_id AND rp.monto_consumo > 0
      AND rp.fecha_hora < v_desde_iso
      AND rp.reserva_id IN (SELECT reserva_id FROM candidatos)
  ),
  candidatos_filtrados AS (
    SELECT c.reserva_id
    FROM candidatos c
    WHERE c.reserva_id NOT IN (SELECT reserva_id FROM ya_contados)
  )
  SELECT
    COALESCE(SUM(CASE WHEN rc.linea = 'buffet' THEN rc.subtotal ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN rc.linea = 'shop' THEN rc.subtotal ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN rc.linea = 'buffet' THEN COALESCE(rc.costo_unitario, 0) * rc.cantidad ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN rc.linea = 'shop' THEN COALESCE(rc.costo_unitario, 0) * rc.cantidad ELSE 0 END), 0)
  INTO v_consumos_buffet_ingreso, v_consumos_shop_ingreso,
       v_consumos_buffet_costo, v_consumos_shop_costo
  FROM reserva_consumos rc
  WHERE rc.club_id = v_club_id
    AND rc.reserva_id IN (SELECT reserva_id FROM candidatos_filtrados);

  v_ingreso_buffet := v_ventas_buffet_ingreso + v_consumos_buffet_ingreso;
  v_ingreso_shop := v_ventas_shop_ingreso + v_consumos_shop_ingreso;
  v_costo_buffet := v_ventas_buffet_costo + v_consumos_buffet_costo;
  v_costo_shop := v_ventas_shop_costo + v_consumos_shop_costo;
  v_costos_directos := v_costo_buffet + v_costo_shop;

  -- 0190: el costo de las cortesías es costo de mercadería del período
  -- (devengado por fecha de la cortesía; no depende del medio de pago).
  SELECT COALESCE(SUM(costo_total), 0)
  INTO v_cortesias_costo
  FROM cortesias
  WHERE club_id = v_club_id
    AND fecha >= v_desde::timestamptz
    AND fecha < (v_hasta + 1)::timestamptz;
  v_costos_directos := v_costos_directos + v_cortesias_costo;

  -- 5. Otros ingresos (auspicios, membresías, etc.)
  WITH otros_agrupados AS (
    SELECT unidad_nombre AS unidad, unidad_tipo AS tipo, SUM(monto) AS monto
    FROM otros_ingresos
    WHERE club_id = v_club_id AND activo = true AND unidad_tipo <> 'financiero'
      AND fecha >= v_desde AND fecha <= v_hasta
      AND (
        p_medio_pago IS NULL
        OR medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    GROUP BY unidad_nombre, unidad_tipo
  ),
  unidades_unidas AS (
    SELECT 'Canchas' AS unidad, 'canchas' AS tipo, v_ingreso_canchas AS monto WHERE v_ingreso_canchas > 0
    UNION ALL SELECT 'Escuela', 'clases', v_ingreso_clases WHERE v_ingreso_clases > 0
    UNION ALL SELECT 'Buffet', 'buffet', v_ingreso_buffet WHERE v_ingreso_buffet > 0
    UNION ALL SELECT 'Shop', 'shop', v_ingreso_shop WHERE v_ingreso_shop > 0
    UNION ALL SELECT unidad, tipo, monto FROM otros_agrupados WHERE monto > 0
  ),
  unidades_agrupadas AS (
    SELECT unidad, tipo, SUM(monto) AS monto
    FROM unidades_unidas
    GROUP BY unidad, tipo
  )
  SELECT COALESCE(
    json_agg(json_build_object('unidad', unidad, 'tipo', tipo, 'monto', monto) ORDER BY monto DESC),
    '[]'::json
  )
  INTO v_json_ingresos_por_unidad
  FROM unidades_agrupadas;

  v_ingresos_total := v_ingreso_canchas + v_ingreso_clases + v_ingreso_buffet + v_ingreso_shop
    + COALESCE((
      SELECT SUM(monto) FROM otros_ingresos
      WHERE club_id = v_club_id AND activo = true AND unidad_tipo <> 'financiero'
        AND fecha >= v_desde AND fecha <= v_hasta
        AND (
          p_medio_pago IS NULL
          OR medio_pago = p_medio_pago
          OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
          OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
        )
    ), 0);

  WITH lineas_todas AS (
    SELECT 'buffet' AS linea, v_costo_buffet AS monto WHERE v_costo_buffet > 0
    UNION ALL SELECT 'shop', v_costo_shop WHERE v_costo_shop > 0
    UNION ALL SELECT 'cortesias', v_cortesias_costo WHERE v_cortesias_costo > 0
  )
  SELECT COALESCE(
    json_agg(json_build_object('linea', linea, 'monto', monto) ORDER BY monto DESC),
    '[]'::json
  )
  INTO v_json_costos_por_linea
  FROM lineas_todas;

  -- 6. Gastos según clasificación
  SELECT
    COALESCE(SUM(CASE WHEN g.clasificacion = 'DIRECT_OTHER' THEN g.monto ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN g.clasificacion = 'STRUCTURE' THEN g.monto ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN g.clasificacion = 'FINANCIAL' THEN g.monto ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN g.clasificacion NOT IN ('DIRECT_MERCHANDISE', 'DIRECT_OTHER', 'STRUCTURE', 'FINANCIAL') THEN g.monto ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN g.clasificacion = 'DIRECT_MERCHANDISE' THEN g.monto ELSE 0 END), 0)
  INTO v_gastos_operativos, v_gastos_estructura, v_gastos_financieros,
       v_gastos_otros, v_compras_mercaderia
  FROM gastos g
  WHERE g.club_id = v_club_id AND g.activo = true
    AND g.fecha_gasto >= v_desde AND g.fecha_gasto <= v_hasta
    AND (
      p_medio_pago IS NULL
      OR g.medio_pago = p_medio_pago
      OR (p_medio_pago IN ('mp', 'mercado_pago') AND g.medio_pago IN ('mp', 'mercado_pago'))
      OR (p_medio_pago = 'tarjeta' AND g.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
    );

  v_gastos_total := v_gastos_operativos + v_gastos_estructura + v_gastos_financieros + v_gastos_otros;

  -- 0187: los sobrantes de arqueo quedan FUERA de ingresos financieros
  -- (tienen su propia línea post-resultado-neto).
  SELECT COALESCE(SUM(monto), 0)
  INTO v_financial_income
  FROM otros_ingresos
  WHERE club_id = v_club_id AND activo = true AND unidad_tipo = 'financiero'
    AND COALESCE(es_sobrante_arqueo, FALSE) = FALSE
    AND fecha >= v_desde AND fecha <= v_hasta
    AND (
      p_medio_pago IS NULL
      OR medio_pago = p_medio_pago
      OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
      OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
    );

  v_margen_bruto := v_ingresos_total - v_costos_directos - v_gastos_operativos;
  v_resultado_operativo := v_margen_bruto - v_gastos_estructura;
  v_net_financial_result := v_financial_income - v_gastos_financieros;
  v_resultado_neto := v_resultado_operativo + v_net_financial_result;
  IF v_ingresos_total > 0 THEN
    v_margen_porcentaje := (v_resultado_neto / v_ingresos_total) * 100;
  ELSE
    v_margen_porcentaje := 0;
  END IF;

  -- 0187: sobrantes de arqueo del período (línea "Otros ingresos (caja)").
  SELECT COALESCE(SUM(monto), 0)
  INTO v_otros_ingresos_arqueo
  FROM otros_ingresos
  WHERE club_id = v_club_id AND activo = true
    AND es_sobrante_arqueo = TRUE
    AND fecha >= v_desde AND fecha <= v_hasta
    AND (
      p_medio_pago IS NULL
      OR medio_pago = p_medio_pago
      OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
      OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
    );

  -- 0187: retiros del dueño del período (restan post-resultado-neto).
  SELECT COALESCE(SUM(monto), 0)
  INTO v_retiros_total
  FROM retiros
  WHERE club_id = v_club_id AND activo = true
    AND fecha >= v_desde AND fecha <= v_hasta;

  v_resultado_final := v_resultado_neto + v_otros_ingresos_arqueo - v_retiros_total;

  WITH gastos_agrupados AS (
    SELECT g.categoria_nombre, g.unidad_nombre, g.unidad_tipo, SUM(g.monto) AS monto
    FROM gastos g
    WHERE g.club_id = v_club_id AND g.activo = true
      AND g.clasificacion <> 'DIRECT_MERCHANDISE'
      AND g.fecha_gasto >= v_desde AND g.fecha_gasto <= v_hasta
      AND (
        p_medio_pago IS NULL
        OR g.medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND g.medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND g.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    GROUP BY g.categoria_nombre, g.unidad_nombre, g.unidad_tipo
    ORDER BY monto DESC
    LIMIT 8
  )
  SELECT COALESCE(
    json_agg(json_build_object(
      'categoria_nombre', categoria_nombre,
      'unidad_nombre', unidad_nombre,
      'unidad_tipo', unidad_tipo,
      'monto', monto
    )),
    '[]'::json
  )
  INTO v_json_top_gastos
  FROM gastos_agrupados;

  WITH movs AS (
    SELECT
      'oi-' || fecha || '-' || unidad_nombre || '-' || monto::text AS id,
      'otro_ingreso' AS tipo, fecha::text AS fecha, unidad_nombre AS descripcion,
      NULL::text AS detalle, monto, '+' AS signo
    FROM otros_ingresos
    WHERE club_id = v_club_id AND activo = true AND fecha >= v_desde AND fecha <= v_hasta
      AND (
        p_medio_pago IS NULL
        OR medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    UNION ALL
    SELECT
      'g-' || g.id::text, 'gasto', g.fecha_gasto::text, g.categoria_nombre,
      COALESCE(g.proveedor, g.unidad_nombre), g.monto, '-'
    FROM gastos g
    WHERE g.club_id = v_club_id AND g.activo = true
      AND g.clasificacion <> 'DIRECT_MERCHANDISE'
      AND g.fecha_gasto >= v_desde AND g.fecha_gasto <= v_hasta
      AND (
        p_medio_pago IS NULL
        OR g.medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND g.medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND g.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    UNION ALL
    SELECT
      'v-' || v.id::text, 'venta', v.fecha_hora::text,
      'Venta mostrador #' || v.id::text, NULL::text, v.monto_total, '+'
    FROM (
      SELECT id, fecha_hora, monto_total
      FROM ventas v
      WHERE club_id = v_club_id AND activa = TRUE
        AND fecha_hora >= v_desde_iso AND fecha_hora <= v_hasta_iso
        AND (
          p_medio_pago IS NULL
          OR EXISTS (
            SELECT 1 FROM venta_pagos vp
            WHERE vp.venta_id = v.id
              AND (
                vp.medio_pago = p_medio_pago
                OR (p_medio_pago IN ('mp', 'mercado_pago') AND vp.medio_pago IN ('mp', 'mercado_pago'))
                OR (p_medio_pago = 'tarjeta' AND vp.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
              )
          )
          OR (
            v.medio_pago = p_medio_pago
            OR (p_medio_pago IN ('mp', 'mercado_pago') AND v.medio_pago IN ('mp', 'mercado_pago'))
            OR (p_medio_pago = 'tarjeta' AND v.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
          )
        )
      ORDER BY fecha_hora DESC
      LIMIT 5
    ) v
  )
  SELECT COALESCE(json_agg(json_build_object(
    'id', id, 'tipo', tipo, 'fecha', fecha, 'descripcion', descripcion,
    'detalle', detalle, 'monto', monto, 'signo', signo
  )), '[]'::json)
  INTO v_json_movimientos
  FROM (SELECT * FROM movs ORDER BY fecha DESC LIMIT 15) sorted_movs;

  WITH dias AS (
    SELECT generate_series(v_desde, v_hasta, '1 day'::interval)::date AS fecha
  ),
  pagos_dia AS (
    SELECT (fecha_hora AT TIME ZONE 'UTC')::date AS fecha,
      SUM(CASE WHEN tipo = 'reembolso' THEN -monto_alquiler ELSE monto_alquiler END) AS monto
    FROM reserva_pagos
    WHERE club_id = v_club_id AND fecha_hora >= v_desde_iso AND fecha_hora <= v_hasta_iso
      AND (
        p_medio_pago IS NULL
        OR medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    GROUP BY 1
  ),
  clases_dia AS (
    SELECT (fecha_hora AT TIME ZONE 'UTC')::date AS fecha, SUM(monto) AS monto
    FROM clase_cobros
    WHERE club_id = v_club_id AND fecha_hora >= v_desde_iso AND fecha_hora <= v_hasta_iso
      AND (
        p_medio_pago IS NULL
        OR medio_pago = p_medio_pago
        OR (p_medio_pago IN ('mp', 'mercado_pago') AND medio_pago IN ('mp', 'mercado_pago'))
        OR (p_medio_pago = 'tarjeta' AND medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
      )
    GROUP BY 1
  ),
  ventas_dia AS (
    SELECT (v.fecha_hora AT TIME ZONE 'UTC')::date AS fecha, SUM(v.monto_total) AS monto
    FROM ventas v
    WHERE v.club_id = v_club_id AND v.activa = TRUE
      AND v.fecha_hora >= v_desde_iso AND v.fecha_hora <= v_hasta_iso
      AND (
        p_medio_pago IS NULL
        OR EXISTS (
          SELECT 1 FROM venta_pagos vp
          WHERE vp.venta_id = v.id
            AND (
              vp.medio_pago = p_medio_pago
              OR (p_medio_pago IN ('mp', 'mercado_pago') AND vp.medio_pago IN ('mp', 'mercado_pago'))
              OR (p_medio_pago = 'tarjeta' AND vp.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
            )
        )
        OR (
          v.medio_pago = p_medio_pago
          OR (p_medio_pago IN ('mp', 'mercado_pago') AND v.medio_pago IN ('mp', 'mercado_pago'))
          OR (p_medio_pago = 'tarjeta' AND v.medio_pago IN ('tarjeta', 'debito', 'credito', 'tarjeta_debito', 'tarjeta_credito'))
        )
      )
    GROUP BY 1
  ),
  monto_dia AS (
    SELECT d.fecha, EXTRACT(DAY FROM d.fecha)::int AS dia,
      COALESCE(p.monto, 0) + COALESCE(c.monto, 0) + COALESCE(v.monto, 0) AS monto
    FROM dias d
    LEFT JOIN pagos_dia p ON d.fecha = p.fecha
    LEFT JOIN clases_dia c ON d.fecha = c.fecha
    LEFT JOIN ventas_dia v ON d.fecha = v.fecha
  ),
  monto_dia_acumulado AS (
    SELECT fecha, dia, monto, SUM(monto) OVER (ORDER BY dia ASC) AS acumulado
    FROM monto_dia
  )
  SELECT COALESCE(json_agg(json_build_object(
    'fecha', fecha::text, 'dia', dia, 'monto', monto, 'acumulado', acumulado
  ) ORDER BY dia ASC), '[]'::json)
  INTO v_json_ingresos_diarios
  FROM monto_dia_acumulado;

  RETURN json_build_object(
    'mes', COALESCE(p_mes, EXTRACT(MONTH FROM v_desde)::int),
    'anio', COALESCE(p_anio, EXTRACT(YEAR FROM v_desde)::int),
    'desde', v_desde::text,
    'hasta', v_hasta::text,
    'medio_pago', p_medio_pago,
    'ingresos_total', v_ingresos_total,
    'ingresos_por_unidad', v_json_ingresos_por_unidad,
    'costos_directos', v_costos_directos,
    'costos_por_linea', v_json_costos_por_linea,
    'gastos_operativos', v_gastos_operativos,
    'gastos_estructura', v_gastos_estructura,
    'gastos_financieros', v_gastos_financieros,
    'gastos_otros', v_gastos_otros,
    'gastos_total', v_gastos_total,
    'financial_income', v_financial_income,
    'financial_expenses', v_gastos_financieros,
    'net_financial_result', v_net_financial_result,
    'resultado_neto', v_resultado_neto,
    -- 0187: líneas post-resultado-neto
    'otros_ingresos_arqueo', v_otros_ingresos_arqueo,
    'retiros_total', v_retiros_total,
    'resultado_final', v_resultado_final,
    'margen_bruto', v_margen_bruto,
    'resultado_operativo', v_resultado_operativo,
    'margen_porcentaje', v_margen_porcentaje,
    'top_gastos_categoria', v_json_top_gastos,
    'movimientos_recientes', v_json_movimientos,
    'compras_mercaderia_periodo', v_compras_mercaderia,
    'ingresos_diarios', v_json_ingresos_diarios
  );
END;
$function$;

GRANT EXECUTE ON FUNCTION public.fn_obtener_resumen_financiero(integer, integer, date, date, varchar) TO authenticated;

-- ============================================================================
-- 2. Libro mayor de cuentas: rama 'retiro' (resta saldo de la cuenta origen)
-- ============================================================================
CREATE OR REPLACE VIEW public.v_movimientos_cuenta
WITH (security_invoker = true) AS
  SELECT rp.cuenta_id, rp.club_id, rp.fecha_hora AS fecha,
         'reserva_pago'::text AS origen, rp.id AS ref_id,
         (CASE WHEN rp.tipo = 'reembolso' THEN -1 ELSE 1 END)::smallint AS signo,
         rp.monto AS monto
  FROM public.reserva_pagos rp WHERE rp.cuenta_id IS NOT NULL
  UNION ALL
  SELECT cc.cuenta_id, cc.club_id, cc.fecha_hora, 'clase_cobro', cc.id, 1::smallint, cc.monto
  FROM public.clase_cobros cc WHERE cc.cuenta_id IS NOT NULL
  UNION ALL
  SELECT vp.cuenta_id, vp.club_id, vp.fecha_hora, 'venta_pago', vp.id, 1::smallint, vp.monto
  FROM public.venta_pagos vp
  JOIN public.ventas v ON v.id = vp.venta_id AND v.club_id = vp.club_id AND v.activa = TRUE
  WHERE vp.cuenta_id IS NOT NULL
  UNION ALL
  SELECT mc.cuenta_id, mc.club_id, mc.fecha_hora, 'mesa_cobro', mc.id, 1::smallint, mc.monto
  FROM public.buffet_mesa_cobros mc WHERE mc.cuenta_id IS NOT NULL
  UNION ALL
  SELECT vpr.cuenta_id, vpr.club_id, vpr.fecha_hora, 'venta_reversion', vpr.id,
         (-1)::smallint, vpr.monto
  FROM public.venta_pagos_reversiones vpr
  JOIN public.ventas v ON v.id = vpr.venta_id AND v.club_id = vpr.club_id AND v.activa = TRUE
  JOIN public.cuentas c ON c.id = vpr.cuenta_id
  WHERE vpr.cuenta_id IS NOT NULL
  UNION ALL
  SELECT g.cuenta_id, g.club_id, g.fecha_pago::timestamptz, 'gasto', g.id, (-1)::smallint, g.monto
  FROM public.gastos g WHERE g.cuenta_id IS NOT NULL AND g.activo = TRUE
  UNION ALL
  SELECT oi.cuenta_id, oi.club_id, oi.fecha_cobro::timestamptz, 'otro_ingreso', oi.id, 1::smallint, oi.monto
  FROM public.otros_ingresos oi WHERE oi.cuenta_id IS NOT NULL AND oi.activo = TRUE
  UNION ALL
  SELECT gc.cuenta_id, gc.club_id, gc.fecha_pago::timestamptz, 'gasto_cuota', gc.id, (-1)::smallint, gc.monto
  FROM public.gasto_cuotas gc WHERE gc.cuenta_id IS NOT NULL
  UNION ALL
  -- 0190: retiros con cuenta de origen restan del saldo de esa cuenta.
  -- activo=TRUE: al anularse el retiro la plata "vuelve".
  SELECT r.cuenta_id, r.club_id, r.fecha::timestamptz, 'retiro', r.id,
         (-1)::smallint, r.monto
  FROM public.retiros r
  WHERE r.cuenta_id IS NOT NULL AND r.activo = TRUE
  UNION ALL
  SELECT COALESCE(cm.cuenta_id, mcd.cuenta_id), cm.club_id, cm.fecha_hora,
         'caja_manual', cm.id,
         (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint, cm.monto
  FROM public.caja_movimientos_manuales cm
  LEFT JOIN public.medio_cuenta_default mcd
    ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  WHERE cm.impacta_cuenta = TRUE
    AND COALESCE(cm.cuenta_id, mcd.cuenta_id) IS NOT NULL
  UNION ALL
  SELECT tr.cuenta_origen_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_origen', tr.id, (-1)::smallint, tr.monto
  FROM public.transferencias tr
  UNION ALL
  SELECT tr.cuenta_destino_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_destino', tr.id, 1::smallint, tr.monto
  FROM public.transferencias tr;

COMMENT ON VIEW public.v_movimientos_cuenta IS
  'Libro mayor derivado de tesorería. 0190: + retiros con cuenta de
   origen (restan saldo; activo=TRUE — la anulación devuelve la plata).';

-- Detalle legible: misma rama para que aparezca en Movimientos de cuentas.
CREATE OR REPLACE VIEW public.v_movimientos_cuenta_detalle_sin_reversion
WITH (security_invoker = true) AS

  -- 1. Cobros de reservas
  SELECT
    ('reserva_pago_' || rp.id)::text AS id,
    rp.club_id,
    rp.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    rp.fecha_hora AS fecha_hora,
    'reserva_pago'::text AS origen,
    CASE
      WHEN rp.tipo = 'reembolso' THEN 'Reembolso Turno'
      WHEN rp.tipo = 'sena' THEN 'Seña Turno'
      ELSE 'Cobro Turno'
    END::text AS concepto,
    COALESCE(rp.observaciones, 'Pago de turno')::text AS detalle,
    (CASE WHEN rp.tipo = 'reembolso' THEN -1 ELSE 1 END)::smallint AS signo,
    rp.monto::numeric(12,2) AS monto,
    rp.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    rp.turno_caja_id
  FROM reserva_pagos rp
  JOIN cuentas c ON c.id = rp.cuenta_id
  LEFT JOIN usuarios u ON u.id = rp.usuario_id
  WHERE rp.cuenta_id IS NOT NULL

  UNION ALL

  -- 2. Cobros de clases
  SELECT
    ('clase_cobro_' || cc.id)::text AS id,
    cc.club_id,
    cc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    cc.fecha_hora AS fecha_hora,
    'clase_cobro'::text AS origen,
    'Cobro Clase'::text AS concepto,
    COALESCE(cc.observaciones, 'Cobro de clase')::text AS detalle,
    1::smallint AS signo,
    cc.monto::numeric(12,2) AS monto,
    cc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    cc.turno_caja_id
  FROM clase_cobros cc
  JOIN cuentas c ON c.id = cc.cuenta_id
  LEFT JOIN usuarios u ON u.id = cc.usuario_id
  WHERE cc.cuenta_id IS NOT NULL

  UNION ALL

  -- 3. Ventas de buffet / mostrador (por cada pago en venta_pagos)
  SELECT
    ('venta_pago_' || vp.id)::text AS id,
    vp.club_id,
    vp.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    vp.fecha_hora AS fecha_hora,
    'venta'::text AS origen,
    'Venta Buffet'::text AS concepto,
    COALESCE(v.observaciones, 'Venta #' || v.id || ' (' || vp.medio_pago || ')')::text AS detalle,
    1::smallint AS signo,
    vp.monto::numeric(12,2) AS monto,
    vp.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    vp.turno_caja_id
  FROM venta_pagos vp
  JOIN ventas v ON v.id = vp.venta_id AND v.activa = TRUE
  JOIN cuentas c ON c.id = vp.cuenta_id
  LEFT JOIN usuarios u ON u.id = vp.usuario_id
  WHERE vp.cuenta_id IS NOT NULL

  UNION ALL

  -- 3b. 0188: abonos de mesas buffet (cobro parcial sobre mesa abierta)
  SELECT
    ('mesa_cobro_' || mc.id)::text AS id,
    mc.club_id,
    mc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    mc.fecha_hora AS fecha_hora,
    'mesa_cobro'::text AS origen,
    'Abono Mesa'::text AS concepto,
    COALESCE(
      NULLIF(TRIM(COALESCE(mc.observaciones, '')), ''),
      'Abono ' || COALESCE(bm.nombre, 'mesa #' || mc.mesa_id::text) || ' (' || mc.medio_pago || ')'
    )::text AS detalle,
    1::smallint AS signo,
    mc.monto::numeric(12,2) AS monto,
    mc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    mc.turno_caja_id
  FROM buffet_mesa_cobros mc
  JOIN cuentas c ON c.id = mc.cuenta_id
  LEFT JOIN buffet_mesas bm ON bm.id = mc.mesa_id
  LEFT JOIN usuarios u ON u.id = mc.usuario_id
  WHERE mc.cuenta_id IS NOT NULL

  UNION ALL

  -- 4. Gastos directos pagados
  SELECT
    ('gasto_' || g.id)::text AS id,
    g.club_id,
    g.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(g.fecha_pago::timestamptz, g.fecha_gasto::timestamptz, g.fecha_alta) AS fecha_hora,
    'gasto'::text AS origen,
    COALESCE(g.categoria_nombre, 'Gasto')::text AS concepto,
    COALESCE(g.observaciones, g.proveedor, 'Gasto')::text AS detalle,
    (-1)::smallint AS signo,
    g.monto::numeric(12,2) AS monto,
    g.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM gastos g
  JOIN cuentas c ON c.id = g.cuenta_id
  LEFT JOIN usuarios u ON u.id = g.usuario_id
  WHERE g.cuenta_id IS NOT NULL
    AND g.activo = TRUE

  UNION ALL

  -- 5. Otros ingresos cobrados
  SELECT
    ('otro_ingreso_' || oi.id)::text AS id,
    oi.club_id,
    oi.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(oi.fecha_cobro::timestamptz, oi.fecha::timestamptz, oi.fecha_alta) AS fecha_hora,
    'otro_ingreso'::text AS origen,
    COALESCE(oi.concepto, 'Otro Ingreso')::text AS concepto,
    oi.observaciones::text AS detalle,
    1::smallint AS signo,
    oi.monto::numeric(12,2) AS monto,
    oi.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM otros_ingresos oi
  JOIN cuentas c ON c.id = oi.cuenta_id
  LEFT JOIN usuarios u ON u.id = oi.usuario_id
  WHERE oi.cuenta_id IS NOT NULL
    AND oi.activo = TRUE

  UNION ALL

  -- 6. Cuotas de gastos pagadas
  SELECT
    ('gasto_cuota_' || gc.id)::text AS id,
    gc.club_id,
    gc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(gc.fecha_pago::timestamptz, gc.fecha_alta) AS fecha_hora,
    'gasto_cuota'::text AS origen,
    ('Pago Cuota Gasto #' || gc.gasto_id)::text AS concepto,
    ('Cuota ' || gc.numero)::text AS detalle,
    (-1)::smallint AS signo,
    gc.monto::numeric(12,2) AS monto,
    gc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM gasto_cuotas gc
  JOIN cuentas c ON c.id = gc.cuenta_id
  LEFT JOIN usuarios u ON u.id = gc.usuario_id
  WHERE gc.cuenta_id IS NOT NULL
    AND gc.fecha_pago IS NOT NULL

  UNION ALL

  -- 7. Movimientos manuales de caja
  SELECT
    ('caja_manual_' || cm.id)::text AS id,
    cm.club_id,
    COALESCE(cm.cuenta_id, mcd.cuenta_id) AS cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    cm.fecha_hora AS fecha_hora,
    'caja_manual'::text AS origen,
    CASE
      WHEN cm.tipo = 'ajuste_positivo' THEN 'Ingreso Manual Caja'
      ELSE 'Retiro Manual Caja'
    END::text AS concepto,
    COALESCE(cm.observaciones, cm.concepto, 'Movimiento manual')::text AS detalle,
    (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint AS signo,
    cm.monto::numeric(12,2) AS monto,
    cm.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    cm.turno_caja_id
  FROM caja_movimientos_manuales cm
  LEFT JOIN medio_cuenta_default mcd
    ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  LEFT JOIN cuentas c ON c.id = COALESCE(cm.cuenta_id, mcd.cuenta_id)
  LEFT JOIN usuarios u ON u.id = cm.usuario_id
  WHERE cm.impacta_cuenta = TRUE
    AND COALESCE(cm.cuenta_id, mcd.cuenta_id) IS NOT NULL

  UNION ALL

  -- 8. 0190: retiros con cuenta de origen (restan; activo=TRUE)
  SELECT
    ('retiro_' || r.id)::text AS id,
    r.club_id,
    r.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    r.fecha::timestamptz AS fecha_hora,
    'retiro'::text AS origen,
    'Retiro'::text AS concepto,
    COALESCE(r.motivo, 'Retiro') || COALESCE(' · ' || r.observaciones, '')::text AS detalle,
    (-1)::smallint AS signo,
    r.monto::numeric(12,2) AS monto,
    r.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM retiros r
  JOIN cuentas c ON c.id = r.cuenta_id
  LEFT JOIN usuarios u ON u.id = r.usuario_id
  WHERE r.cuenta_id IS NOT NULL
    AND r.activo = TRUE;

COMMENT ON VIEW public.v_movimientos_cuenta_detalle_sin_reversion IS
  'Detalle del libro mayor sin reversiones de venta. 0190: + rama retiro
   (los retiros con cuenta de origen restan del saldo de la cuenta).';

-- ============================================================================
-- 3. turnos_caja: columnas de salida de efectivo al cierre (auditoría)
-- ============================================================================
ALTER TABLE public.turnos_caja
  ADD COLUMN IF NOT EXISTS salida_efectivo DECIMAL(12,2),
  ADD COLUMN IF NOT EXISTS salida_efectivo_accion VARCHAR(20),
  ADD COLUMN IF NOT EXISTS salida_efectivo_cuenta_id BIGINT
    REFERENCES public.cuentas(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.turnos_caja.salida_efectivo IS
  '0190: cuánto efectivo salió del cajón al cerrar (retiro o depósito). '
  'NULL/0 = todo el contado pasó a la próxima caja.';

-- ============================================================================
-- 4. fn_cerrar_caja — qué pasa con el efectivo contado (los 3 casos)
-- ============================================================================
DROP FUNCTION IF EXISTS public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_cerrar_caja(
  p_turno_caja_id BIGINT,
  p_efectivo_contado DECIMAL,
  p_observaciones TEXT DEFAULT NULL,
  p_diferencia_accion VARCHAR DEFAULT NULL,
  p_diferencia_cuenta_id BIGINT DEFAULT NULL,
  p_diferencia_motivo TEXT DEFAULT NULL,
  p_contado_accion VARCHAR DEFAULT NULL,
  p_contado_monto DECIMAL DEFAULT NULL,
  p_contado_cuenta_id BIGINT DEFAULT NULL
)
RETURNS public.turnos_caja
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_turno public.turnos_caja;
  v_entradas_cobros DECIMAL(12,2);
  v_movimientos_neto DECIMAL(12,2);
  v_otros_ingresos_efectivo DECIMAL(12,2);
  v_gastos_efectivo DECIMAL(12,2);
  v_cuotas_efectivo DECIMAL(12,2);
  v_transferencias_neto DECIMAL(12,2);
  v_esperado DECIMAL(12,2);
  v_diferencia DECIMAL(12,2);
  v_cuenta_caja BIGINT;
  v_cuenta_destino BIGINT;
  v_uni_id BIGINT;
  v_uni_nombre VARCHAR(80);
  v_accion VARCHAR;
  v_motivo TEXT;
  -- 0190: disposición del efectivo contado
  v_contado_accion VARCHAR;
  v_salida_contado DECIMAL(12,2) := 0;
BEGIN
  IF current_user_rol() NOT IN ('admin','vendedor')
     AND NOT has_user_permission('caja', 'editar') THEN
    RAISE EXCEPTION 'No tenés permisos para cerrar la caja.';
  END IF;
  IF p_efectivo_contado IS NULL OR p_efectivo_contado < 0 THEN
    RAISE EXCEPTION 'El efectivo contado es obligatorio y no puede ser negativo.';
  END IF;

  v_club_id := current_club_id();

  SELECT * INTO v_turno
  FROM public.turnos_caja
  WHERE id = p_turno_caja_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Caja no encontrada.';
  END IF;
  IF v_turno.cerrada_en IS NOT NULL THEN
    RAISE EXCEPTION 'Esta caja ya está cerrada.';
  END IF;

  -- Entradas de cobros que entran al cajón (es_caja_fisica).
  -- 0188: + abonos de mesas buffet (buffet_mesa_cobros).
  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'reembolso' THEN -monto ELSE monto END
  ), 0)
  INTO v_entradas_cobros
  FROM (
    SELECT monto, tipo
      FROM public.reserva_pagos
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM public.cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT vp.monto, 'pago' AS tipo
      FROM public.venta_pagos vp
      WHERE vp.turno_caja_id = p_turno_caja_id
        AND vp.cuenta_id IN (SELECT id FROM public.cuentas
                             WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT monto, 'pago' AS tipo
      FROM public.clase_cobros
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM public.cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT mc.monto, 'pago' AS tipo
      FROM public.buffet_mesa_cobros mc
      WHERE mc.turno_caja_id = p_turno_caja_id
        AND mc.cuenta_id IN (SELECT id FROM public.cuentas
                             WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
  ) entradas;

  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'ajuste_positivo' THEN monto ELSE -monto END
  ), 0)
  INTO v_movimientos_neto
  FROM public.caja_movimientos_manuales
  WHERE turno_caja_id = p_turno_caja_id;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_otros_ingresos_efectivo
  FROM public.otros_ingresos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_gastos_efectivo
  FROM public.gastos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_cuotas_efectivo
  FROM public.gasto_cuotas
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE);

  SELECT COALESCE(SUM(
    (CASE WHEN cuenta_destino_id IN (SELECT id FROM public.cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
    -
    (CASE WHEN cuenta_origen_id  IN (SELECT id FROM public.cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
  ), 0)
  INTO v_transferencias_neto
  FROM public.transferencias
  WHERE turno_caja_id = p_turno_caja_id;

  v_esperado := v_turno.monto_apertura
              + v_entradas_cobros
              + v_movimientos_neto
              + v_otros_ingresos_efectivo
              - v_gastos_efectivo
              - v_cuotas_efectivo
              + v_transferencias_neto;

  v_diferencia := p_efectivo_contado - v_esperado;

  -- 0190: la cuenta de caja física se necesita tanto para la diferencia
  -- como para la disposición del contado — se resuelve una sola vez.
  SELECT c.id INTO v_cuenta_caja
  FROM public.cuentas c
  WHERE c.club_id = v_club_id
    AND c.es_caja_fisica = TRUE
    AND c.activa = TRUE
  ORDER BY c.orden, c.id
  LIMIT 1;

  IF ABS(v_diferencia) > 0.01 THEN
    v_motivo := NULLIF(TRIM(COALESCE(p_diferencia_motivo, '')), '');
    IF v_motivo IS NULL THEN
      RAISE EXCEPTION
        'La caja tiene una diferencia de % — indicá el motivo para poder cerrar.',
        TO_CHAR(v_diferencia, 'FM999G999G999D99');
    END IF;

    IF v_cuenta_caja IS NULL THEN
      RAISE EXCEPTION
        'No hay cuenta de caja física activa para asentar la diferencia.';
    END IF;

    IF v_diferencia > 0 THEN
      v_accion := NULLIF(TRIM(COALESCE(p_diferencia_accion, '')), '');
      IF v_accion NOT IN ('dejar_en_caja','retirado') THEN
        RAISE EXCEPTION
          'Hay un sobrante de % — indicá si queda en caja o se retiró/depositó.',
          TO_CHAR(v_diferencia, 'FM999G999G999D99');
      END IF;

      IF v_accion = 'dejar_en_caja' THEN
        v_cuenta_destino := v_cuenta_caja;
      ELSE
        SELECT c.id INTO v_cuenta_destino
        FROM public.cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del sobrante no existe o no pertenece a tu club.';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'Si el sobrante queda en caja elegí "Queda en caja"; si se depositó, elegí una cuenta que no sea la caja física.';
        END IF;
      END IF;

      SELECT u.id, u.nombre INTO v_uni_id, v_uni_nombre
      FROM public.unidades_negocio u
      WHERE u.club_id = v_club_id
        AND u.tipo = 'financiero'
        AND u.activa = TRUE
      ORDER BY u.orden, u.id
      LIMIT 1;
      IF v_uni_id IS NULL THEN
        RAISE EXCEPTION
          'El club no tiene la unidad Financiero configurada. Inicializá las finanzas del club antes de cerrar con sobrante.';
      END IF;

      INSERT INTO public.otros_ingresos (
        club_id, unidad_id, unidad_nombre, unidad_tipo,
        concepto, monto, fecha, fecha_cobro, medio_pago,
        turno_caja_id, cuenta_id, observaciones, usuario_id,
        es_sobrante_arqueo
      ) VALUES (
        v_club_id, v_uni_id, v_uni_nombre, 'financiero',
        'Sobrante de arqueo', v_diferencia, CURRENT_DATE, CURRENT_DATE, 'efectivo',
        p_turno_caja_id, v_cuenta_destino, v_motivo, auth.uid(),
        TRUE
      );

    ELSE
      IF p_diferencia_cuenta_id IS NOT NULL THEN
        SELECT c.id INTO v_cuenta_destino
        FROM public.cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del faltante no existe o no pertenece a tu club.';
        END IF;
        IF v_cuenta_destino = v_cuenta_caja OR EXISTS (
          SELECT 1 FROM public.cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'La cuenta destino del faltante no puede ser la caja física.';
        END IF;

        INSERT INTO public.transferencias (
          club_id, cuenta_origen_id, cuenta_destino_id, monto, fecha,
          concepto, observaciones, turno_caja_id, usuario_id
        ) VALUES (
          v_club_id, v_cuenta_caja, v_cuenta_destino, ABS(v_diferencia),
          CURRENT_DATE, 'Faltante de arqueo', v_motivo, NULL, auth.uid()
        );
      ELSE
        INSERT INTO public.caja_movimientos_manuales (
          club_id, turno_caja_id, tipo, monto, concepto, observaciones,
          usuario_id, cuenta_id, impacta_cuenta
        ) VALUES (
          v_club_id, p_turno_caja_id, 'ajuste_negativo', ABS(v_diferencia),
          'Faltante de arqueo', v_motivo, auth.uid(),
          v_cuenta_caja, TRUE
        );
      END IF;
    END IF;
  END IF;

  -- ========================================================================
  -- 0190: qué pasa con el EFECTIVO CONTADO (aplica a los 3 casos:
  -- faltante, cuadrado y sobrante).
  --   'pasa'     → queda en el cajón, pasa a la próxima apertura (default).
  --   'retiro'   → sale del club: INSERT en retiros con cuenta = caja
  --                física → resta saldo de caja y del resultado final.
  --   'deposito' → transferencia caja→cuenta destino (turno_caja_id NULL:
  --                el contado ya la refleja; atarla la contaría dos veces).
  -- En retiro/deposito el monto es editable (default = todo el contado);
  -- lo que no se saca pasa a la próxima caja.
  -- ========================================================================
  v_contado_accion := NULLIF(TRIM(COALESCE(p_contado_accion, '')), '');
  IF v_contado_accion IS NULL THEN
    v_contado_accion := 'pasa';
  END IF;
  IF v_contado_accion NOT IN ('pasa','retiro','deposito') THEN
    RAISE EXCEPTION 'Acción inválida para el efectivo contado.';
  END IF;

  IF v_contado_accion IN ('retiro','deposito') AND p_efectivo_contado > 0 THEN
    IF v_cuenta_caja IS NULL THEN
      RAISE EXCEPTION
        'No hay cuenta de caja física activa para asentar la salida de efectivo.';
    END IF;

    v_salida_contado := COALESCE(p_contado_monto, p_efectivo_contado);
    IF v_salida_contado <= 0 OR v_salida_contado > p_efectivo_contado + 0.005 THEN
      RAISE EXCEPTION
        'El monto que sale del cajón debe ser mayor a 0 y no superar el efectivo contado (%).',
        TO_CHAR(p_efectivo_contado, 'FM999G999G999D99');
    END IF;

    IF v_contado_accion = 'deposito' THEN
      SELECT c.id INTO v_cuenta_destino
      FROM public.cuentas c
      WHERE c.id = p_contado_cuenta_id
        AND c.club_id = v_club_id
        AND c.activa = TRUE;
      IF v_cuenta_destino IS NULL THEN
        RAISE EXCEPTION 'La cuenta destino del depósito no existe o no pertenece a tu club.';
      END IF;
      IF v_cuenta_destino = v_cuenta_caja OR EXISTS (
        SELECT 1 FROM public.cuentas c
        WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
      ) THEN
        RAISE EXCEPTION
          'La cuenta destino del depósito no puede ser la caja física.';
      END IF;

      INSERT INTO public.transferencias (
        club_id, cuenta_origen_id, cuenta_destino_id, monto, fecha,
        concepto, observaciones, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_cuenta_caja, v_cuenta_destino, v_salida_contado,
        CURRENT_DATE, 'Depósito de efectivo al cierre', p_observaciones,
        NULL, auth.uid()
      );
    ELSE
      -- 'retiro': sale del club → tabla retiros con cuenta = caja física
      -- (resta saldo de caja en el libro mayor y el resultado final del EERR).
      INSERT INTO public.retiros (
        club_id, fecha, monto, motivo, observaciones, cuenta_id, usuario_id
      ) VALUES (
        v_club_id, CURRENT_DATE, v_salida_contado,
        'Retiro de efectivo al cierre de caja', p_observaciones,
        v_cuenta_caja, auth.uid()
      );
    END IF;
  END IF;

  UPDATE public.turnos_caja
  SET cerrada_en = NOW(),
      usuario_cierre = auth.uid(),
      efectivo_esperado = v_esperado,
      efectivo_contado = p_efectivo_contado,
      diferencia = v_diferencia,
      observaciones_cierre = p_observaciones,
      salida_efectivo = CASE WHEN v_contado_accion IN ('retiro','deposito')
                             THEN v_salida_contado ELSE NULL END,
      salida_efectivo_accion = CASE WHEN v_contado_accion IN ('retiro','deposito')
                                    THEN v_contado_accion ELSE NULL END,
      salida_efectivo_cuenta_id = CASE WHEN v_contado_accion = 'deposito'
                                       THEN v_cuenta_destino ELSE NULL END
  WHERE id = p_turno_caja_id
  RETURNING * INTO v_turno;

  RETURN v_turno;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT, VARCHAR, DECIMAL, BIGINT)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
