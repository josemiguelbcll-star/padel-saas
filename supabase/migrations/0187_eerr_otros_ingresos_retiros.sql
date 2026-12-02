-- ============================================================================
-- 0187 — Sobrantes como "Otros ingresos", faltante→transferencia, retiros
--
-- Pedido del cliente (feedback de arqueo):
--   1. El SOBRANTE de arqueo no debe aparecer como "Ingresos financieros"
--      en el EERR → se marca con es_sobrante_arqueo y el resumen financiero
--      lo saca de financial_income y lo expone como línea propia
--      "Otros ingresos (caja)" debajo del Resultado neto.
--   2. El FALTANTE puede tener cuenta destino → en vez de ajuste_negativo
--      (pérdida) se registra una TRANSFERENCIA caja→destino por el faltante
--      (la plata fue a otro lado). Sin cuenta → ajuste_negativo como antes.
--   3. Nueva tabla `retiros` (retiros del dueño): registro simple
--      (fecha, monto, motivo, cuenta opcional) que NO toca saldos y resta
--      en el EERR después del Resultado neto.
--   4. fn_obtener_resumen_financiero devuelve campos nuevos:
--      otros_ingresos_arqueo, retiros_total, resultado_final.
--
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. otros_ingresos.es_sobrante_arqueo
-- ============================================================================
ALTER TABLE otros_ingresos
  ADD COLUMN IF NOT EXISTS es_sobrante_arqueo BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill: los sobrantes ya asentados por 0183 (concepto exacto).
UPDATE otros_ingresos
SET es_sobrante_arqueo = TRUE
WHERE concepto = 'Sobrante de arqueo'
  AND unidad_tipo = 'financiero'
  AND es_sobrante_arqueo = FALSE;

COMMENT ON COLUMN otros_ingresos.es_sobrante_arqueo IS
  'TRUE = sobrante de arqueo de caja. Se reporta como línea propia "Otros ingresos (caja)" debajo del Resultado neto — NO suma a Ingresos financieros ni al Resultado neto.';

-- ============================================================================
-- 2. fn_cerrar_caja — sobrante flaggeado + faltante con cuenta destino
--    (mismo cuerpo que 0183, cambios marcados con 0187)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cerrar_caja(
  p_turno_caja_id BIGINT,
  p_efectivo_contado DECIMAL,
  p_observaciones TEXT DEFAULT NULL,
  p_diferencia_accion VARCHAR DEFAULT NULL,
  p_diferencia_cuenta_id BIGINT DEFAULT NULL,
  p_diferencia_motivo TEXT DEFAULT NULL
)
RETURNS turnos_caja
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_turno turnos_caja;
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
  FROM turnos_caja
  WHERE id = p_turno_caja_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Caja no encontrada.';
  END IF;
  IF v_turno.cerrada_en IS NOT NULL THEN
    RAISE EXCEPTION 'Esta caja ya está cerrada.';
  END IF;

  -- Entradas de cobros que entran al cajón (es_caja_fisica)
  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'reembolso' THEN -monto ELSE monto END
  ), 0)
  INTO v_entradas_cobros
  FROM (
    SELECT monto, tipo
      FROM reserva_pagos
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT vp.monto, 'pago' AS tipo
      FROM venta_pagos vp
      WHERE vp.turno_caja_id = p_turno_caja_id
        AND vp.cuenta_id IN (SELECT id FROM cuentas
                             WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT monto, 'pago' AS tipo
      FROM clase_cobros
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
  ) entradas;

  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'ajuste_positivo' THEN monto ELSE -monto END
  ), 0)
  INTO v_movimientos_neto
  FROM caja_movimientos_manuales
  WHERE turno_caja_id = p_turno_caja_id;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_otros_ingresos_efectivo
  FROM otros_ingresos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_gastos_efectivo
  FROM gastos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_cuotas_efectivo
  FROM gasto_cuotas
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE);

  SELECT COALESCE(SUM(
    (CASE WHEN cuenta_destino_id IN (SELECT id FROM cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
    -
    (CASE WHEN cuenta_origen_id  IN (SELECT id FROM cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
  ), 0)
  INTO v_transferencias_neto
  FROM transferencias
  WHERE turno_caja_id = p_turno_caja_id;

  v_esperado := v_turno.monto_apertura
              + v_entradas_cobros
              + v_movimientos_neto
              + v_otros_ingresos_efectivo
              - v_gastos_efectivo
              - v_cuotas_efectivo
              + v_transferencias_neto;

  v_diferencia := p_efectivo_contado - v_esperado;

  -- =====================================================================
  -- Asiento de la diferencia en flujo de caja
  -- =====================================================================
  IF ABS(v_diferencia) > 0.01 THEN
    v_motivo := NULLIF(TRIM(COALESCE(p_diferencia_motivo, '')), '');
    IF v_motivo IS NULL THEN
      RAISE EXCEPTION
        'La caja tiene una diferencia de % — indicá el motivo para poder cerrar.',
        TO_CHAR(v_diferencia, 'FM999G999G999D99');
    END IF;

    SELECT c.id INTO v_cuenta_caja
    FROM cuentas c
    WHERE c.club_id = v_club_id
      AND c.es_caja_fisica = TRUE
      AND c.activa = TRUE
    ORDER BY c.orden, c.id
    LIMIT 1;

    IF v_cuenta_caja IS NULL THEN
      RAISE EXCEPTION
        'No hay cuenta de caja física activa para asentar la diferencia.';
    END IF;

    IF v_diferencia > 0 THEN
      -- ── SOBRA: OTRO INGRESO "Sobrante de arqueo" flaggeado
      --    (es_sobrante_arqueo → línea "Otros ingresos (caja)" del EERR,
      --    debajo del Resultado neto — NO "Ingresos financieros").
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
        FROM cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del sobrante no existe o no pertenece a tu club.';
        END IF;
        IF EXISTS (
          SELECT 1 FROM cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'Si el sobrante queda en caja elegí "Queda en caja"; si se depositó, elegí una cuenta que no sea la caja física.';
        END IF;
      END IF;

      SELECT u.id, u.nombre INTO v_uni_id, v_uni_nombre
      FROM unidades_negocio u
      WHERE u.club_id = v_club_id
        AND u.tipo = 'financiero'
        AND u.activa = TRUE
      ORDER BY u.orden, u.id
      LIMIT 1;
      IF v_uni_id IS NULL THEN
        RAISE EXCEPTION
          'El club no tiene la unidad Financiero configurada. Inicializá las finanzas del club antes de cerrar con sobrante.';
      END IF;

      INSERT INTO otros_ingresos (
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
      -- ── FALTANTE ──────────────────────────────────────────────────
      -- 0187: si el usuario indica cuenta destino, la plata faltante
      -- "fue" a esa cuenta → transferencia caja→destino (el saldo de la
      -- caja baja al contado y la cuenta destino recibe el faltante).
      -- turno_caja_id = NULL a propósito: la transferencia se asienta AL
      -- CERRAR — el contado ya la refleja; atarla a este turno la
      -- contaría dos veces en el esperado del arqueo.
      -- Sin cuenta destino → ajuste_negativo (pérdida real, solo flujo).
      IF p_diferencia_cuenta_id IS NOT NULL THEN
        SELECT c.id INTO v_cuenta_destino
        FROM cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del faltante no existe o no pertenece a tu club.';
        END IF;
        IF v_cuenta_destino = v_cuenta_caja OR EXISTS (
          SELECT 1 FROM cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'La cuenta destino del faltante no puede ser la caja física.';
        END IF;

        INSERT INTO transferencias (
          club_id, cuenta_origen_id, cuenta_destino_id, monto, fecha,
          concepto, observaciones, turno_caja_id, usuario_id
        ) VALUES (
          v_club_id, v_cuenta_caja, v_cuenta_destino, ABS(v_diferencia),
          CURRENT_DATE, 'Faltante de arqueo', v_motivo, NULL, auth.uid()
        );
      ELSE
        INSERT INTO caja_movimientos_manuales (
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

  UPDATE turnos_caja
  SET cerrada_en = NOW(),
      usuario_cierre = auth.uid(),
      efectivo_esperado = v_esperado,
      efectivo_contado = p_efectivo_contado,
      diferencia = v_diferencia,
      observaciones_cierre = p_observaciones
  WHERE id = p_turno_caja_id
  RETURNING * INTO v_turno;

  RETURN v_turno;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT)
  TO authenticated;

-- ============================================================================
-- 3. Tabla retiros (retiros del dueño — solo registro, no mueve saldos)
-- ============================================================================
CREATE TABLE retiros (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubes(id),

  fecha DATE NOT NULL DEFAULT CURRENT_DATE,
  monto DECIMAL(12,2) NOT NULL CHECK (monto > 0),
  motivo VARCHAR(200) NOT NULL,
  observaciones TEXT,

  -- Cuenta de la que salió la plata (informativo — el retiro NO genera
  -- movimiento de tesorería ni toca saldos).
  cuenta_id BIGINT REFERENCES cuentas(id) ON DELETE RESTRICT,

  activo BOOLEAN NOT NULL DEFAULT TRUE,
  usuario_id UUID NOT NULL REFERENCES usuarios(id),
  fecha_alta TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_retiros_club_fecha ON retiros (club_id, fecha DESC);

COMMENT ON TABLE retiros IS
  'Retiros del dueño del club. Registro informativo (no mueve saldos de
   cuentas): resta en el EERR como línea "Retiros del dueño" debajo del
   Resultado neto. Corregir = anular (activo=false) y cargar otro.';

ALTER TABLE retiros ENABLE ROW LEVEL SECURITY;

CREATE POLICY "retiros_select_propio_club"
ON retiros FOR SELECT TO authenticated
USING (club_id = current_club_id());

-- Sin policies INSERT/UPDATE/DELETE → solo vía RPCs (SECURITY DEFINER).

-- ============================================================================
-- 3.b RPC fn_registrar_retiro
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_registrar_retiro(
  p_monto DECIMAL,
  p_motivo VARCHAR,
  p_fecha DATE DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS retiros
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_retiro retiros;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('finanzas', 'editar')
     AND current_user_rol() <> 'admin' THEN
    RAISE EXCEPTION 'No tenés permisos para registrar retiros.';
  END IF;

  IF p_monto IS NULL OR p_monto <= 0 THEN
    RAISE EXCEPTION 'El monto del retiro debe ser mayor a 0.';
  END IF;
  IF p_motivo IS NULL OR LENGTH(TRIM(p_motivo)) = 0 THEN
    RAISE EXCEPTION 'Indicá el motivo del retiro.';
  END IF;

  IF p_cuenta_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM cuentas
    WHERE id = p_cuenta_id AND club_id = v_club_id AND activa = TRUE
  ) THEN
    RAISE EXCEPTION 'La cuenta indicada no existe, está inactiva o no es de tu club.';
  END IF;

  INSERT INTO retiros (
    club_id, fecha, monto, motivo, observaciones, cuenta_id, usuario_id
  ) VALUES (
    v_club_id,
    COALESCE(p_fecha, CURRENT_DATE),
    p_monto,
    TRIM(p_motivo),
    NULLIF(TRIM(COALESCE(p_observaciones, '')), ''),
    p_cuenta_id,
    v_usuario_id
  )
  RETURNING * INTO v_retiro;

  RETURN v_retiro;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_registrar_retiro(DECIMAL, VARCHAR, DATE, BIGINT, TEXT)
  TO authenticated;

COMMENT ON FUNCTION public.fn_registrar_retiro(DECIMAL, VARCHAR, DATE, BIGINT, TEXT) IS
  'Registra un retiro del dueño (solo registro — no mueve saldos). Resta en el EERR post-Resultado neto. 0187.';

-- ============================================================================
-- 3.c RPC fn_anular_retiro
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_anular_retiro(
  p_retiro_id BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
BEGIN
  v_club_id := current_club_id();

  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('finanzas', 'editar')
     AND current_user_rol() <> 'admin' THEN
    RAISE EXCEPTION 'No tenés permisos para anular retiros.';
  END IF;

  UPDATE retiros
  SET activo = FALSE
  WHERE id = p_retiro_id
    AND club_id = v_club_id
    AND activo = TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El retiro no existe, ya está anulado o no es de tu club.';
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_anular_retiro(BIGINT) TO authenticated;

COMMENT ON FUNCTION public.fn_anular_retiro(BIGINT) IS
  'Anula un retiro del dueño (activo=false — el EERR deja de restarlo). 0187.';

-- ============================================================================
-- 4. fn_obtener_resumen_financiero — campos nuevos
--    (mismo cuerpo que 0162 + otros_ingresos_arqueo / retiros_total /
--     resultado_final; los sobrantes salen de financial_income)
-- ============================================================================
DROP FUNCTION IF EXISTS public.fn_obtener_resumen_financiero(integer, integer);
DROP FUNCTION IF EXISTS public.fn_obtener_resumen_financiero(integer, integer, date, date, varchar);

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

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- FIN 0187 — Sobrantes como "Otros ingresos", faltante→transferencia, retiros
-- ============================================================================
--
-- VERIFICACIÓN POST-MIGRACIÓN:
-- 1. Cerrar caja con sobrante → el EERR muestra "Otros ingresos (caja)"
--    debajo del Resultado neto (NO en Ingresos financieros).
-- 2. Cerrar caja con faltante + cuenta destino → aparece una
--    transferencia "Faltante de arqueo" caja→destino en Tesorería.
-- 3. Registrar un retiro en Finanzas → resta en "Retiros del dueño" y el
--    "Resultado final del club" baja. Anularlo → vuelve.
