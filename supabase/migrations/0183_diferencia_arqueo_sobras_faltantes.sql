-- ============================================================================
-- 0183_diferencia_arqueo_sobras_faltantes.sql
--
-- Hoy fn_cerrar_caja guarda diferencia = contado − esperado y nada más:
-- el saldo de la cuenta de caja queda al nivel del ESPERADO, no del
-- contado físico → descuadre permanente en libros.
--
-- Decisión de producto:
--   - La diferencia SOLO toca flujo de caja (cuentas), NO el EERR…
--     EXCEPTO la SOBRA, que va a EERR como OTROS INGRESOS
--     ("Sobrante de arqueo", unidad Financiero) — se acumula en el
--     tiempo como ingreso del club.
--   - SOBRA:
--       'dejar_en_caja' → otro_ingreso con cuenta = caja física
--         (la plata queda en el cajón y pasa a la próxima caja).
--       'retirado'     → otro_ingreso con cuenta = destino elegido
--         (banco/billetera — la plata se depositó).
--     En ambos casos el otro_ingreso lleva cuenta_id → impacta el saldo
--     de la cuenta (v_movimientos_cuenta) Y el EERR (otros ingresos).
--   - FALTANTE:
--       ajuste_negativo en caja_movimientos_manuales con cuenta = caja
--       física → el saldo baja al nivel del contado (menos caja para
--       compromisos). Solo flujo de caja, NO toca EERR.
--   - Toda diferencia exige motivo (auditoría).
--
-- Nueva firma (6 params). La vieja de 3 se dropea: el frontend se
-- actualiza junto con esta migración.
--
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT);

CREATE OR REPLACE FUNCTION public.fn_cerrar_caja(
  p_turno_caja_id BIGINT,
  p_efectivo_contado DECIMAL,
  p_observaciones TEXT DEFAULT NULL,
  p_diferencia_accion VARCHAR DEFAULT NULL,      -- 'dejar_en_caja' | 'retirado' (solo sobra)
  p_diferencia_cuenta_id BIGINT DEFAULT NULL,    -- cuenta destino (solo 'retirado')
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
  -- 0183: resolución de la diferencia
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

  -- ── Entradas de cobros que entran al cajón (es_caja_fisica) ──────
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

  -- ── Movimientos manuales (neto) ──────────────────────────────────
  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'ajuste_positivo' THEN monto ELSE -monto END
  ), 0)
  INTO v_movimientos_neto
  FROM caja_movimientos_manuales
  WHERE turno_caja_id = p_turno_caja_id;

  -- ── Otros ingresos al cajón (SUMAN) ──────────────────────────────
  SELECT COALESCE(SUM(monto), 0)
  INTO v_otros_ingresos_efectivo
  FROM otros_ingresos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  -- ── Gastos pagados directo del cajón (RESTAN) ────────────────────
  SELECT COALESCE(SUM(monto), 0)
  INTO v_gastos_efectivo
  FROM gastos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  -- ── Cuotas de gastos pagadas del cajón (RESTAN) ──────────────────
  SELECT COALESCE(SUM(monto), 0)
  INTO v_cuotas_efectivo
  FROM gasto_cuotas
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE);

  -- ── Transferencias que mueven efectivo del cajón ──────────────────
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
  -- 0183 — Asiento de la diferencia en flujo de caja
  -- =====================================================================
  IF ABS(v_diferencia) > 0.01 THEN
    v_motivo := NULLIF(TRIM(COALESCE(p_diferencia_motivo, '')), '');
    IF v_motivo IS NULL THEN
      RAISE EXCEPTION
        'La caja tiene una diferencia de % — indicá el motivo para poder cerrar.',
        TO_CHAR(v_diferencia, 'FM999G999G999D99');
    END IF;

    -- Cuenta de caja física del club (la del cajón — primera por orden)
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
      -- ── SOBRA: va a EERR como OTRO INGRESO "Sobrante de arqueo"
      --    (unidad Financiero) con cuenta destino → suma al saldo de la
      --    cuenta Y al estado de resultados.
      v_accion := NULLIF(TRIM(COALESCE(p_diferencia_accion, '')), '');
      IF v_accion NOT IN ('dejar_en_caja','retirado') THEN
        RAISE EXCEPTION
          'Hay un sobrante de % — indicá si queda en caja o se retiró/depositó.',
          TO_CHAR(v_diferencia, 'FM999G999G999D99');
      END IF;

      IF v_accion = 'dejar_en_caja' THEN
        v_cuenta_destino := v_cuenta_caja;
      ELSE
        -- 'retirado': la plata se depositó en otra cuenta (no caja física)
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

      -- Unidad de negocio Financiero (donde cae el sobrante en el EERR)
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
        turno_caja_id, cuenta_id, observaciones, usuario_id
      ) VALUES (
        v_club_id, v_uni_id, v_uni_nombre, 'financiero',
        'Sobrante de arqueo', v_diferencia, CURRENT_DATE, CURRENT_DATE, 'efectivo',
        p_turno_caja_id, v_cuenta_destino, v_motivo, auth.uid()
      );

    ELSE
      -- ── FALTANTE: sale de la caja física (menos plata para compromisos).
      --    Solo flujo de caja — NO toca el EERR.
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

COMMIT;

-- ============================================================================
-- FIN 0183_diferencia_arqueo_sobras_faltantes.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIÓN POST-MIGRACIÓN
-- ============================================================================
-- 1. Cerrar una caja cuadrada → cierra normal, sin movimientos extra.
-- 2. Cerrar con sobra eligiendo "Queda en caja" → aparece un OTRO INGRESO
--    "Sobrante de arqueo" (unidad Financiero) en EERR y el saldo de la
--    cuenta caja sube al nivel del contado.
-- 3. Cerrar con sobrante "retirado" a una cuenta banco → el otro ingreso
--    cae en esa cuenta.
-- 4. Cerrar con faltante → aparece un movimiento manual "Faltante de
--    arqueo" (egreso) en la cuenta caja; NO aparece en el EERR.
-- 5. Cerrar con diferencia sin motivo → error pidiendo motivo.
