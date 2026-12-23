-- ============================================================================
-- 0216_corregir_monto_pago_reserva.sql
--
-- fn_corregir_monto_pago_reserva: corregir el MONTO de un cobro de turno sin
-- tener que eliminarlo y volver a cobrarlo.
--
-- Caso real (Signo D): se registró un pago de $14.500 que no existió (o fue
-- por otro monto) y no había forma de corregirlo — solo borrar el cobro
-- entero y recobrar, lo que pierde el medio/cuenta originales y ensucia el
-- historial.
--
-- Reglas (idénticas a fn_eliminar_pago_reserva / fn_reasignar_cuenta_cobro):
--   - vendedor/admin; turno cerrado → no se puede.
--   - Si el cobro entró a una caja YA CERRADA → solo admin + motivo
--     obligatorio, y si la plata era del cajón se genera el ajuste
--     (negativo si baja el monto, positivo si sube) en la caja ABIERTA
--     actual con impacta_cuenta=FALSE (el arqueo absorbe, el libro no
--     duplica porque v_movimientos_cuenta_detalle deriva de reserva_pagos
--     en vivo).
--   - Snapshot del pago original en reserva_pagos_correcciones SIEMPRE
--     (auditoría de toda corrección de monto).
--   - Recalcula reservas.monto_pagado / monto_sena / estado y el
--     cuota_fija de la persona igual que fn_eliminar_pago_reserva.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_corregir_monto_pago_reserva(
  p_pago_id BIGINT,
  p_monto_nuevo DECIMAL(12,2),
  p_motivo TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pago reserva_pagos;
  v_reserva reservas;
  v_rol TEXT := current_user_rol();
  v_caja_cerrada BOOLEAN := FALSE;
  v_turno_caja turnos_caja;
  v_caja_abierta BIGINT;
  v_diff DECIMAL(12,2);
  v_entro_al_cajon BOOLEAN := FALSE;
  v_nuevo_monto_pagado DECIMAL(12,2) := 0;
  v_nuevo_monto_sena DECIMAL(12,2) := 0;
  v_nuevo_estado VARCHAR(20);
  v_total_pagado_persona DECIMAL(12,2) := 0;
BEGIN
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para corregir cobros de reservas.';
  END IF;

  IF p_monto_nuevo IS NULL OR p_monto_nuevo <= 0 THEN
    RAISE EXCEPTION 'El monto corregido tiene que ser mayor a cero. Si el cobro no existió, eliminá el pago.';
  END IF;

  SELECT * INTO v_pago
  FROM reserva_pagos
  WHERE id = p_pago_id AND club_id = current_club_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El pago no existe o no pertenece a tu club.';
  END IF;

  SELECT * INTO v_reserva
  FROM reservas
  WHERE id = v_pago.reserva_id AND club_id = current_club_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La reserva asociada al pago no existe o no pertenece a tu club.';
  END IF;

  IF v_reserva.estado = 'cerrada' THEN
    RAISE EXCEPTION 'No se pueden corregir cobros de un turno que ya ha sido cerrado.';
  END IF;

  IF v_pago.monto = p_monto_nuevo THEN
    RETURN; -- nada que corregir
  END IF;

  -- ¿El cobro entró a una caja que ya está cerrada?
  IF v_pago.turno_caja_id IS NOT NULL THEN
    SELECT * INTO v_turno_caja
    FROM turnos_caja
    WHERE id = v_pago.turno_caja_id;
    IF FOUND AND v_turno_caja.cerrada_en IS NOT NULL THEN
      v_caja_cerrada := TRUE;
    END IF;
  END IF;

  -- ¿La plata de este cobro entró al cajón físico? (mismo criterio que
  -- fn_eliminar_pago_reserva: por cuenta, fallback cuenta NULL + efectivo)
  SELECT EXISTS (
    SELECT 1 FROM cuentas c
    WHERE c.id = v_pago.cuenta_id
      AND c.club_id = current_club_id()
      AND c.es_caja_fisica = TRUE
  ) INTO v_entro_al_cajon;
  IF NOT v_entro_al_cajon AND v_pago.cuenta_id IS NULL
     AND v_pago.medio_pago = 'efectivo' THEN
    v_entro_al_cajon := TRUE;
  END IF;

  v_diff := p_monto_nuevo - v_pago.monto;

  -- Snapshot de auditoría SIEMPRE.
  INSERT INTO public.reserva_pagos_correcciones (
    club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
    monto, medio_pago, turno_caja_id, usuario_id
  ) VALUES (
    current_club_id(), v_reserva.id, v_pago.id,
    COALESCE(NULLIF(BTRIM(p_motivo), ''),
      'Corrección de monto: ' || v_pago.monto || ' → ' || p_monto_nuevo),
    to_jsonb(v_pago) || jsonb_build_object('monto_nuevo', p_monto_nuevo),
    v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, auth.uid()
  );

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la corrección.';
    END IF;

    -- Ajuste en la caja ABIERTA actual solo si la plata era del cajón.
    -- impacta_cuenta=FALSE: el pago corregido sigue en el libro vía
    -- reserva_pagos; el ajuste es solo para el arqueo de hoy.
    IF v_entro_al_cajon THEN
      v_caja_abierta := current_club_caja_abierta();
      IF v_caja_abierta IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta para registrar la corrección del cobro.';
      END IF;
      INSERT INTO public.caja_movimientos_manuales (
        club_id, turno_caja_id, tipo, monto, concepto, observaciones, usuario_id,
        impacta_cuenta
      ) VALUES (
        current_club_id(), v_caja_abierta,
        CASE WHEN v_diff < 0 THEN 'ajuste_negativo' ELSE 'ajuste_positivo' END,
        ABS(v_diff),
        'Corrección de monto de cobro (reserva #' || v_reserva.id || ')',
        BTRIM(p_motivo), auth.uid(), FALSE
      );
    END IF;
  END IF;

  UPDATE reserva_pagos
  SET monto = p_monto_nuevo
  WHERE id = p_pago_id;

  -- Recalcular totales de la reserva (misma lógica que fn_eliminar_pago_reserva)
  SELECT
    COALESCE(SUM(monto_alquiler), 0),
    COALESCE(SUM(CASE WHEN tipo = 'sena' THEN monto ELSE 0 END), 0)
  INTO v_nuevo_monto_pagado, v_nuevo_monto_sena
  FROM reserva_pagos
  WHERE reserva_id = v_reserva.id;

  IF v_reserva.estado NOT IN ('cancelada', 'cerrada', 'jugada') THEN
    IF v_nuevo_monto_pagado >= v_reserva.monto_total AND v_reserva.monto_total > 0 THEN
      v_nuevo_estado := 'pagada';
    ELSIF v_nuevo_monto_pagado > 0 THEN
      v_nuevo_estado := 'senada';
    ELSE
      v_nuevo_estado := 'pendiente';
    END IF;
  ELSE
    v_nuevo_estado := v_reserva.estado;
  END IF;

  UPDATE reservas
  SET
    monto_pagado = LEAST(v_reserva.monto_total, v_nuevo_monto_pagado),
    monto_sena = v_nuevo_monto_sena,
    estado = v_nuevo_estado
  WHERE id = v_reserva.id;

  -- Recalcular cuota_fija de la persona (misma lógica que eliminar)
  IF v_pago.reserva_jugador_id IS NOT NULL THEN
    SELECT COALESCE(SUM(monto), 0) INTO v_total_pagado_persona
    FROM reserva_pagos
    WHERE reserva_jugador_id = v_pago.reserva_jugador_id;

    IF v_total_pagado_persona = 0 THEN
      UPDATE reserva_jugadores
      SET cuota_fija = NULL
      WHERE id = v_pago.reserva_jugador_id;
    ELSE
      UPDATE reserva_jugadores
      SET cuota_fija = v_total_pagado_persona
      WHERE id = v_pago.reserva_jugador_id
        AND cuota_fija IS NOT NULL
        AND cuota_fija > v_total_pagado_persona;
    END IF;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_corregir_monto_pago_reserva(BIGINT, DECIMAL, TEXT)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
