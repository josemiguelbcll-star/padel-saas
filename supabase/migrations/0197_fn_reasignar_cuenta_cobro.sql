-- ============================================================================
-- 0197: fn_reasignar_cuenta_cobro — corregir la cuenta de un cobro de turno
--       o clase sin anularlo y recobrarlo
-- ============================================================================
--
-- Caso real: una seña/pago se registró en la cuenta equivocada (ej: efectivo
-- cuando fue transferencia). Antes había que anular el pago y volver a
-- cobrar — funciona, pero genera dos movimientos y pierde el vínculo
-- original. Esta RPC mueve el cobro a la cuenta correcta en un solo paso.
--
-- Reglas (mismas que fn_eliminar_pago_reserva, migración 0180):
--   - vendedor/admin; si el cobro entró a una caja YA CERRADA → solo admin
--     y motivo obligatorio.
--   - Si la caja del cobro sigue abierta: solo cambia cuenta_id +
--     medio_pago; el arqueo del cierre se calcula después y ya toma la
--     cuenta nueva. No hace falta compensación.
--   - Si la caja cerró y la plata vieja era del cajón (es_caja_fisica):
--     ajuste_negativo en la caja ABIERTA actual (impacta_cuenta=FALSE —
--     el arqueo absorbe la diferencia, el libro no se duplica).
--   - Si la caja cerró y la cuenta NUEVA es caja física: ajuste_positivo
--     en la caja abierta (la plata "llega" al cajón hoy).
--   - Snapshot del estado anterior en reserva_pagos_correcciones /
--     clase_cobros_correcciones (motivo 'Reasignación de cuenta').
--   - turno_caja_id se recalcula como en el cobro original (0058): si la
--     cuenta nueva es caja física el cobro queda atado a la caja (la
--     abierta, o la que ya tenía si sigue abierta); si NO es caja física
--     se desliga (NULL) para que deje de contar en el arqueo y en la
--     lista de movimientos del día.
--
-- El libro mayor (v_movimientos_cuenta_detalle) deriva de cuenta_id en
-- vivo: al cambiarlo, el movimiento "salta" de cuenta en todas las
-- pantallas sin tocar nada más.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_reasignar_cuenta_cobro(
  p_origen TEXT,          -- 'reserva_pago' | 'clase_cobro'
  p_id BIGINT,            -- reserva_pagos.id o clase_cobros.id
  p_cuenta_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := current_club_id();
  v_rol TEXT := current_user_rol();
  v_cuenta_vieja cuentas;
  v_cuenta_nueva cuentas;
  v_medio_nuevo VARCHAR(20);
  v_cuenta_vieja_nombre TEXT;
  v_caja_cerrada BOOLEAN := FALSE;
  v_entro_al_cajon BOOLEAN := FALSE;
  v_nueva_es_caja BOOLEAN := FALSE;
  v_caja_abierta BIGINT;
  v_reserva_id BIGINT;
  v_clase_id BIGINT;
  v_fecha_clase DATE;
  v_turno_caja_id BIGINT;
  v_monto NUMERIC;
  v_medio_actual VARCHAR(30);
  v_obs TEXT;
  v_turno_caja_nuevo BIGINT;
  v_caja_abierta_para_atar BIGINT;
BEGIN
  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para corregir cuentas de cobros.';
  END IF;
  IF p_origen NOT IN ('reserva_pago', 'clase_cobro') THEN
    RAISE EXCEPTION 'Origen inválido: %', p_origen;
  END IF;

  -- Cuenta destino: del club, activa.
  SELECT * INTO v_cuenta_nueva
  FROM public.cuentas
  WHERE id = p_cuenta_id AND club_id = v_club_id AND activa = TRUE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cuenta destino no existe, está inactiva o no es de tu club.';
  END IF;

  -- Medio derivado de la cuenta nueva (misma regla que mapCuentaTipoToMedio).
  v_medio_nuevo := CASE
    WHEN v_cuenta_nueva.es_caja_fisica OR v_cuenta_nueva.tipo = 'efectivo' THEN 'efectivo'
    WHEN v_cuenta_nueva.tipo = 'billetera' THEN 'mp'
    WHEN v_cuenta_nueva.tipo = 'banco' THEN 'transferencia'
    ELSE 'otro'
  END;
  v_nueva_es_caja := v_cuenta_nueva.es_caja_fisica OR v_cuenta_nueva.tipo = 'efectivo';

  IF p_origen = 'reserva_pago' THEN
    -- ── Cobro de turno ────────────────────────────────────────────────
    DECLARE
      v_pago reserva_pagos;
      v_reserva reservas;
    BEGIN
      SELECT * INTO v_pago
      FROM public.reserva_pagos
      WHERE id = p_id AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El pago no existe o no pertenece a tu club.';
      END IF;

      SELECT * INTO v_reserva
      FROM public.reservas
      WHERE id = v_pago.reserva_id AND club_id = v_club_id;
      IF v_reserva.estado = 'cerrada' THEN
        RAISE EXCEPTION 'No se puede corregir la cuenta de un turno ya cerrado.';
      END IF;

      IF v_pago.cuenta_id IS NOT NULL THEN
        SELECT * INTO v_cuenta_vieja
        FROM public.cuentas WHERE id = v_pago.cuenta_id;
      END IF;
      v_cuenta_vieja_nombre := COALESCE(v_cuenta_vieja.nombre, '(sin cuenta)');

      -- ¿El cobro entró a una caja ya cerrada?
      IF v_pago.turno_caja_id IS NOT NULL THEN
        v_turno_caja_id := v_pago.turno_caja_id;
        SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
        FROM public.turnos_caja WHERE id = v_pago.turno_caja_id;
        v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
      END IF;

      -- ¿La plata vieja entró al cajón? Por cuenta (es_caja_fisica);
      -- fallback: cuenta NULL + medio efectivo (datos viejos).
      v_entro_al_cajon := COALESCE(v_cuenta_vieja.es_caja_fisica, FALSE)
        OR v_cuenta_vieja.tipo = 'efectivo';
      IF NOT v_entro_al_cajon AND v_pago.cuenta_id IS NULL
         AND v_pago.medio_pago = 'efectivo' THEN
        v_entro_al_cajon := TRUE;
      END IF;

      IF v_caja_cerrada THEN
        IF v_rol <> 'admin' THEN
          RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
        END IF;
        IF NULLIF(BTRIM(COALESCE(p_motivo, '')), '') IS NULL THEN
          RAISE EXCEPTION 'Indicá el motivo de la corrección.';
        END IF;
        -- Compensación de arqueo si alguna de las dos cuentas es cajón.
        IF v_entro_al_cajon OR v_nueva_es_caja THEN
          v_caja_abierta := current_club_caja_abierta();
          IF v_caja_abierta IS NULL THEN
            RAISE EXCEPTION 'No hay caja abierta para registrar la corrección del cobro.';
          END IF;
          IF v_entro_al_cajon THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_negativo', v_pago.monto,
              'Corrección de cuenta (reserva #' || v_reserva.id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
          IF v_nueva_es_caja THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_positivo', v_pago.monto,
              'Corrección de cuenta (reserva #' || v_reserva.id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
        END IF;
      END IF;

      -- Auditoría: snapshot del cobro antes del cambio.
      INSERT INTO public.reserva_pagos_correcciones (
        club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
        monto, medio_pago, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_reserva.id, v_pago.id,
        'Reasignación de cuenta: ' || v_cuenta_vieja_nombre || ' → '
          || v_cuenta_nueva.nombre || COALESCE(' · ' || BTRIM(p_motivo), ''),
        to_jsonb(v_pago),
        v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, auth.uid()
      );

      -- turno_caja_id según la cuenta nueva (misma regla que el cobro,
      -- 0058): caja física → atada a la caja; no física → NULL.
      -- Si la caja vieja ya cerró, se conserva el turno original: el
      -- arqueo de esa caja quedó congelado y la compensación ya se hizo
      -- con el ajuste manual en la caja abierta.
      IF v_caja_cerrada THEN
        v_turno_caja_nuevo := v_pago.turno_caja_id;
      ELSIF v_cuenta_nueva.es_caja_fisica THEN
        v_turno_caja_nuevo := COALESCE(
          v_pago.turno_caja_id, current_club_caja_abierta()
        );
        IF v_turno_caja_nuevo IS NULL THEN
          RAISE EXCEPTION
            'No hay caja abierta. Abrí la caja del día antes de mover un cobro a una cuenta de efectivo.';
        END IF;
      ELSE
        v_turno_caja_nuevo := NULL;
      END IF;

      v_obs := NULLIF(TRIM(COALESCE(v_pago.observaciones, '')), '');
      UPDATE public.reserva_pagos
      SET
        cuenta_id = v_cuenta_nueva.id,
        medio_pago = v_medio_nuevo,
        turno_caja_id = v_turno_caja_nuevo,
        observaciones = NULLIF(
          TRIM(COALESCE(v_obs || ' · ', '')
            || 'Cuenta: ' || v_cuenta_vieja_nombre || ' → ' || v_cuenta_nueva.nombre),
          ''
        )
      WHERE id = v_pago.id;

      v_monto := v_pago.monto;
      v_medio_actual := v_pago.medio_pago;
      v_reserva_id := v_reserva.id;
    END;
  ELSE
    -- ── Cobro de clase ────────────────────────────────────────────────
    DECLARE
      v_cobro clase_cobros;
    BEGIN
      SELECT * INTO v_cobro
      FROM public.clase_cobros
      WHERE id = p_id AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El cobro no existe o no pertenece a tu club.';
      END IF;

      IF v_cobro.cuenta_id IS NOT NULL THEN
        SELECT * INTO v_cuenta_vieja
        FROM public.cuentas WHERE id = v_cobro.cuenta_id;
      END IF;
      v_cuenta_vieja_nombre := COALESCE(v_cuenta_vieja.nombre, '(sin cuenta)');

      IF v_cobro.turno_caja_id IS NOT NULL THEN
        v_turno_caja_id := v_cobro.turno_caja_id;
        SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
        FROM public.turnos_caja WHERE id = v_cobro.turno_caja_id;
        v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
      END IF;

      v_entro_al_cajon := COALESCE(v_cuenta_vieja.es_caja_fisica, FALSE)
        OR v_cuenta_vieja.tipo = 'efectivo';
      IF NOT v_entro_al_cajon AND v_cobro.cuenta_id IS NULL
         AND v_cobro.medio_pago = 'efectivo' THEN
        v_entro_al_cajon := TRUE;
      END IF;

      IF v_caja_cerrada THEN
        IF v_rol <> 'admin' THEN
          RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
        END IF;
        IF NULLIF(BTRIM(COALESCE(p_motivo, '')), '') IS NULL THEN
          RAISE EXCEPTION 'Indicá el motivo de la corrección.';
        END IF;
        IF v_entro_al_cajon OR v_nueva_es_caja THEN
          v_caja_abierta := current_club_caja_abierta();
          IF v_caja_abierta IS NULL THEN
            RAISE EXCEPTION 'No hay caja abierta para registrar la corrección del cobro.';
          END IF;
          IF v_entro_al_cajon THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_negativo', v_cobro.monto,
              'Corrección de cuenta (clase #' || v_cobro.clase_id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
          IF v_nueva_es_caja THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_positivo', v_cobro.monto,
              'Corrección de cuenta (clase #' || v_cobro.clase_id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
        END IF;
      END IF;

      INSERT INTO public.clase_cobros_correcciones (
        club_id, clase_id, clase_cobro_id, fecha, motivo, snapshot_cobro,
        monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_cobro.clase_id, v_cobro.id,
        v_cobro.fecha,
        'Reasignación de cuenta: ' || v_cuenta_vieja_nombre || ' → '
          || v_cuenta_nueva.nombre || COALESCE(' · ' || BTRIM(p_motivo), ''),
        to_jsonb(v_cobro),
        v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
        v_cobro.turno_caja_id, auth.uid()
      );

      -- turno_caja_id según la cuenta nueva (misma regla que el cobro).
      IF v_caja_cerrada THEN
        v_turno_caja_nuevo := v_cobro.turno_caja_id;
      ELSIF v_cuenta_nueva.es_caja_fisica THEN
        v_turno_caja_nuevo := COALESCE(
          v_cobro.turno_caja_id, current_club_caja_abierta()
        );
        IF v_turno_caja_nuevo IS NULL THEN
          RAISE EXCEPTION
            'No hay caja abierta. Abrí la caja del día antes de mover un cobro a una cuenta de efectivo.';
        END IF;
      ELSE
        v_turno_caja_nuevo := NULL;
      END IF;

      v_obs := NULLIF(TRIM(COALESCE(v_cobro.observaciones, '')), '');
      UPDATE public.clase_cobros
      SET
        cuenta_id = v_cuenta_nueva.id,
        medio_pago = v_medio_nuevo,
        turno_caja_id = v_turno_caja_nuevo,
        observaciones = NULLIF(
          TRIM(COALESCE(v_obs || ' · ', '')
            || 'Cuenta: ' || v_cuenta_vieja_nombre || ' → ' || v_cuenta_nueva.nombre),
          ''
        )
      WHERE id = v_cobro.id;

      v_monto := v_cobro.monto;
      v_medio_actual := v_cobro.medio_pago;
      v_clase_id := v_cobro.clase_id;
      v_fecha_clase := v_cobro.fecha;
    END;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'origen', p_origen,
    'id', p_id,
    'monto', v_monto,
    'medio_anterior', v_medio_actual,
    'cuenta_anterior', v_cuenta_vieja_nombre,
    'cuenta_nueva', v_cuenta_nueva.nombre,
    'reserva_id', v_reserva_id,
    'clase_id', v_clase_id,
    'fecha_clase', v_fecha_clase,
    'caja_ya_cerrada', v_caja_cerrada
  );
END;
$$;

COMMENT ON FUNCTION public.fn_reasignar_cuenta_cobro(TEXT, BIGINT, BIGINT, TEXT) IS
  'Reasigna la cuenta de un cobro de turno (reserva_pagos) o clase
   (clase_cobros). Si el cobro entró a una caja cerrada requiere admin +
   motivo y compensa el arqueo con ajustes en la caja abierta. Deja
   snapshot en *_correcciones. 0197.';

GRANT EXECUTE ON FUNCTION public.fn_reasignar_cuenta_cobro(TEXT, BIGINT, BIGINT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- Reparación de consistencia: turno_caja_id solo debe estar cargado cuando
-- la cuenta del cobro es caja física (regla de 0058). Cubre reasignaciones
-- hechas con la versión anterior de esta función, que no recalculaba el
-- turno y dejaban el cobro contando en el arqueo de la caja.
-- ----------------------------------------------------------------------------
UPDATE public.reserva_pagos rp
SET turno_caja_id = NULL
FROM public.cuentas c
WHERE c.id = rp.cuenta_id
  AND c.es_caja_fisica = FALSE
  AND rp.turno_caja_id IS NOT NULL;

UPDATE public.clase_cobros cc
SET turno_caja_id = NULL
FROM public.cuentas c
WHERE c.id = cc.cuenta_id
  AND c.es_caja_fisica = FALSE
  AND cc.turno_caja_id IS NOT NULL;

COMMIT;

NOTIFY pgrst, 'reload schema';
