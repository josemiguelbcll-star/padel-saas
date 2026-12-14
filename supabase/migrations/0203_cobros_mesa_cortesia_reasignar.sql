-- ============================================================================
-- Migración 0203: Corrección de cuenta en abonos de mesa y pagos de venta
--   + cortesías por ítem al cerrar mesas buffet.
--
-- 1) Auditoría de correcciones: buffet_mesa_cobros_correcciones y
--    venta_pagos_correcciones (espejo de reserva/clase_cobros_correcciones).
-- 2) fn_reasignar_cuenta_cobro: nuevos orígenes 'mesa_cobro' y 'venta_pago'
--    para corregir "cobró en la cuenta/medio equivocado" (ej. QR anotado
--    como transferencia) sin anular y recobrar.
-- 3) fn_cerrar_venta_mesa + p_cortesia JSONB: permite marcar parte de los
--    consumos de la mesa como cortesía. Esos ítems NO se cobran ni entran
--    a venta_items/venta_pagos; se registran en cortesias/cortesia_items
--    (el apartado Cortesías de Inventario) SIN nuevo movimiento de stock —
--    el consumo ya descontó con fuente='mesa_consumo'. El total de la
--    venta y el saldo pendiente se calculan solo sobre lo cobrado.
--    Si TODO es cortesía no se crea venta: la mesa se cierra igual.
-- 4) Idempotencia de ventas: ventas.clave_idempotencia (única por club)
--    + p_clave_idempotencia en fn_cerrar_venta y fn_cerrar_venta_mesa —
--    un doble submit/retry devuelve la venta ya creada en vez de duplicarla.
-- ============================================================================

BEGIN;

-- ── 1. Auditoría de correcciones ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.buffet_mesa_cobros_correcciones (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id),
  -- Sin FK al cobro/mesa: la auditoría debe sobrevivir al borrado.
  mesa_id BIGINT NOT NULL,
  mesa_cobro_id BIGINT NOT NULL,
  motivo TEXT NOT NULL,
  snapshot_cobro JSONB NOT NULL,
  monto DECIMAL(12,2) NOT NULL,
  medio_pago VARCHAR(30) NOT NULL,
  cuenta_id BIGINT,
  turno_caja_id BIGINT,
  usuario_id UUID NOT NULL REFERENCES auth.users(id),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mesa_cobros_correcciones_club_fecha
  ON public.buffet_mesa_cobros_correcciones(club_id, fecha_hora);
CREATE INDEX IF NOT EXISTS idx_mesa_cobros_correcciones_mesa
  ON public.buffet_mesa_cobros_correcciones(mesa_id);

ALTER TABLE public.buffet_mesa_cobros_correcciones ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS buffet_mesa_cobros_correcciones_select ON public.buffet_mesa_cobros_correcciones;
CREATE POLICY buffet_mesa_cobros_correcciones_select
  ON public.buffet_mesa_cobros_correcciones FOR SELECT TO authenticated
  USING (club_id = public.current_club_id());
GRANT SELECT ON public.buffet_mesa_cobros_correcciones TO authenticated;

CREATE TABLE IF NOT EXISTS public.venta_pagos_correcciones (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id),
  venta_id BIGINT NOT NULL,
  venta_pago_id BIGINT NOT NULL,
  motivo TEXT NOT NULL,
  snapshot_pago JSONB NOT NULL,
  monto DECIMAL(12,2) NOT NULL,
  medio_pago VARCHAR(30) NOT NULL,
  cuenta_id BIGINT,
  turno_caja_id BIGINT,
  usuario_id UUID NOT NULL REFERENCES auth.users(id),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_venta_pagos_correcciones_club_fecha
  ON public.venta_pagos_correcciones(club_id, fecha_hora);
CREATE INDEX IF NOT EXISTS idx_venta_pagos_correcciones_venta
  ON public.venta_pagos_correcciones(venta_id);

ALTER TABLE public.venta_pagos_correcciones ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS venta_pagos_correcciones_select ON public.venta_pagos_correcciones;
CREATE POLICY venta_pagos_correcciones_select
  ON public.venta_pagos_correcciones FOR SELECT TO authenticated
  USING (club_id = public.current_club_id());
GRANT SELECT ON public.venta_pagos_correcciones TO authenticated;

-- ── 1b. Idempotencia de ventas ───────────────────────────────────────────────
ALTER TABLE public.ventas
  ADD COLUMN IF NOT EXISTS clave_idempotencia TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ventas_clave_idempotencia
  ON public.ventas(club_id, clave_idempotencia)
  WHERE clave_idempotencia IS NOT NULL;

-- ── 2. fn_reasignar_cuenta_cobro: + 'mesa_cobro' y 'venta_pago' ─────────────
-- Cuerpo de 0197 + dos ramas nuevas. Reglas idénticas: vendedor/admin;
-- caja cerrada → solo admin + motivo + compensación en caja abierta;
-- snapshot en tabla de auditoría; turno_caja_id se recalcula por la cuenta.
CREATE OR REPLACE FUNCTION public.fn_reasignar_cuenta_cobro(
  p_origen TEXT,          -- 'reserva_pago' | 'clase_cobro' | 'mesa_cobro' | 'venta_pago'
  p_id BIGINT,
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
  IF p_origen NOT IN ('reserva_pago', 'clase_cobro', 'mesa_cobro', 'venta_pago') THEN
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
  ELSIF p_origen = 'clase_cobro' THEN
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
  ELSIF p_origen = 'mesa_cobro' THEN
    -- ── Abono parcial de mesa buffet (0188) ───────────────────────────
    DECLARE
      v_cobro buffet_mesa_cobros;
      v_mesa_nombre TEXT;
    BEGIN
      SELECT * INTO v_cobro
      FROM public.buffet_mesa_cobros
      WHERE id = p_id AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El cobro no existe o no pertenece a tu club.';
      END IF;

      SELECT nombre INTO v_mesa_nombre
      FROM public.buffet_mesas WHERE id = v_cobro.mesa_id;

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
              'Corrección de cuenta (mesa ' || COALESCE(v_mesa_nombre, '#' || v_cobro.mesa_id::TEXT) || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
          IF v_nueva_es_caja THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_positivo', v_cobro.monto,
              'Corrección de cuenta (mesa ' || COALESCE(v_mesa_nombre, '#' || v_cobro.mesa_id::TEXT) || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
        END IF;
      END IF;

      INSERT INTO public.buffet_mesa_cobros_correcciones (
        club_id, mesa_id, mesa_cobro_id, motivo, snapshot_cobro,
        monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_cobro.mesa_id, v_cobro.id,
        'Reasignación de cuenta: ' || v_cuenta_vieja_nombre || ' → '
          || v_cuenta_nueva.nombre || COALESCE(' · ' || BTRIM(p_motivo), ''),
        to_jsonb(v_cobro),
        v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
        v_cobro.turno_caja_id, auth.uid()
      );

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
      UPDATE public.buffet_mesa_cobros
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
      v_reserva_id := NULL;
    END;
  ELSE
    -- ── Pago de venta (buffet/mostrador, venta_pagos) ─────────────────
    DECLARE
      v_pago venta_pagos;
      v_venta_activa BOOLEAN;
    BEGIN
      SELECT * INTO v_pago
      FROM public.venta_pagos
      WHERE id = p_id AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El pago no existe o no pertenece a tu club.';
      END IF;

      SELECT activa INTO v_venta_activa
      FROM public.ventas WHERE id = v_pago.venta_id;
      IF v_venta_activa IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'No se puede corregir la cuenta de una venta anulada.';
      END IF;

      IF v_pago.cuenta_id IS NOT NULL THEN
        SELECT * INTO v_cuenta_vieja
        FROM public.cuentas WHERE id = v_pago.cuenta_id;
      END IF;
      v_cuenta_vieja_nombre := COALESCE(v_cuenta_vieja.nombre, '(sin cuenta)');

      IF v_pago.turno_caja_id IS NOT NULL THEN
        v_turno_caja_id := v_pago.turno_caja_id;
        SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
        FROM public.turnos_caja WHERE id = v_pago.turno_caja_id;
        v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
      END IF;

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
              'Corrección de cuenta (venta #' || v_pago.venta_id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
          IF v_nueva_es_caja THEN
            INSERT INTO public.caja_movimientos_manuales (
              club_id, turno_caja_id, tipo, monto, concepto, observaciones,
              usuario_id, impacta_cuenta
            ) VALUES (
              v_club_id, v_caja_abierta, 'ajuste_positivo', v_pago.monto,
              'Corrección de cuenta (venta #' || v_pago.venta_id || ')',
              BTRIM(p_motivo), auth.uid(), FALSE
            );
          END IF;
        END IF;
      END IF;

      INSERT INTO public.venta_pagos_correcciones (
        club_id, venta_id, venta_pago_id, motivo, snapshot_pago,
        monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_pago.venta_id, v_pago.id,
        'Reasignación de cuenta: ' || v_cuenta_vieja_nombre || ' → '
          || v_cuenta_nueva.nombre || COALESCE(' · ' || BTRIM(p_motivo), ''),
        to_jsonb(v_pago),
        v_pago.monto, v_pago.medio_pago, v_pago.cuenta_id,
        v_pago.turno_caja_id, auth.uid()
      );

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

      -- venta_pagos no tiene columna observaciones: la trazabilidad queda
      -- en venta_pagos_correcciones (snapshot + motivo).
      UPDATE public.venta_pagos
      SET
        cuenta_id = v_cuenta_nueva.id,
        medio_pago = v_medio_nuevo,
        turno_caja_id = v_turno_caja_nuevo
      WHERE id = v_pago.id;

      v_monto := v_pago.monto;
      v_medio_actual := v_pago.medio_pago;
      v_reserva_id := NULL;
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
  'Reasigna la cuenta de un cobro: turno (reserva_pagos), clase
   (clase_cobros), abono de mesa (buffet_mesa_cobros) o pago de venta
   (venta_pagos). Si el cobro entró a una caja cerrada requiere admin +
   motivo y compensa el arqueo con ajustes en la caja abierta. Deja
   snapshot en *_correcciones. 0197 + 0203.';

GRANT EXECUTE ON FUNCTION public.fn_reasignar_cuenta_cobro(TEXT, BIGINT, BIGINT, TEXT) TO authenticated;

-- Consistencia: turno_caja_id solo cuando la cuenta es caja física
-- (misma regla que 0058) — cubre las tablas nuevas también.
UPDATE public.buffet_mesa_cobros mc
SET turno_caja_id = NULL
FROM public.cuentas c
WHERE c.id = mc.cuenta_id
  AND c.es_caja_fisica = FALSE
  AND mc.turno_caja_id IS NOT NULL;

UPDATE public.venta_pagos vp
SET turno_caja_id = NULL
FROM public.cuentas c
WHERE c.id = vp.cuenta_id
  AND c.es_caja_fisica = FALSE
  AND vp.turno_caja_id IS NOT NULL;

-- ── 3. fn_cerrar_venta_mesa con cortesías por ítem ──────────────────────────
-- Misma firma de 0188 + p_cortesia JSONB DEFAULT NULL:
--   {"entregado_por": "texto", "observaciones": "texto",
--    "items": [{"producto_id": 1, "cantidad": 2}]}
-- Los ítems de cortesía se validan contra los consumos de la mesa
-- (producto y cantidad no pueden superar lo consumido), NO generan
-- venta_items ni cobro, y quedan en cortesias/cortesia_items con
-- snapshot de costo — sin movimiento de stock extra (ya salió como
-- 'mesa_consumo'). Si no queda nada cobrable no se crea venta.
DROP FUNCTION IF EXISTS public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB);
DROP FUNCTION IF EXISTS public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB, JSONB);

CREATE OR REPLACE FUNCTION public.fn_cerrar_venta_mesa(
  p_mesa_id BIGINT,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_jugador_id BIGINT DEFAULT NULL,
  p_pagos JSONB DEFAULT NULL,
  p_cortesia JSONB DEFAULT NULL,
  p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS public.ventas
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_mesa public.buffet_mesas;
  v_venta public.ventas;
  v_producto public.productos;
  v_total DECIMAL(12,2) := 0;
  v_abonado DECIMAL(12,2);
  v_pendiente DECIMAL(12,2);
  v_pids BIGINT[];
  v_cants INT[];
  -- ítems cobrables (consumos − cortesías)
  v_bpids BIGINT[];
  v_bcants INT[];
  v_i INT;
  -- pagos del saldo restante
  v_turno_caja_id BIGINT := NULL;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  v_sum_pagos DECIMAL(12,2) := 0;
  v_elem JSONB;
  v_elem_medio VARCHAR(30);
  v_elem_monto DECIMAL(12,2);
  v_elem_cuenta_id BIGINT;
  v_elem_es_caja BOOLEAN;
  v_elem_turno BIGINT;
  v_tiene_efectivo BOOLEAN := FALSE;
  v_medios_distintos INT;
  v_header_medio VARCHAR(30);
  v_header_cuenta BIGINT := NULL;
  -- cortesías
  v_tiene_cortesia BOOLEAN := FALSE;
  v_cpids BIGINT[];
  v_ccants INT[];
  v_cort_entregado TEXT;
  v_cort_obs TEXT;
  v_cortesia_id BIGINT;
  v_cort_prod public.productos;
  v_cort_costo NUMERIC(12,2);
  v_cort_sub NUMERIC(12,2);
  v_cort_total NUMERIC(12,2) := 0;
  v_cort_j INT;
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para cerrar ventas de mesa.';
  END IF;

  -- Idempotencia (0203): un retry/doble submit con la misma clave
  -- devuelve la venta ya creada en vez de duplicar el cierre.
  IF p_clave_idempotencia IS NOT NULL THEN
    SELECT * INTO v_venta
    FROM public.ventas
    WHERE club_id = v_club_id AND clave_idempotencia = p_clave_idempotencia;
    IF FOUND THEN
      RETURN v_venta;
    END IF;
  END IF;

  -- Lock de la mesa + validación.
  SELECT * INTO v_mesa
  FROM public.buffet_mesas
  WHERE id = p_mesa_id AND club_id = v_club_id AND abierta = TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La mesa no existe, no pertenece a tu club o ya está cerrada.';
  END IF;

  -- Consolidar consumos (mismo patrón que fn_cerrar_venta).
  SELECT
    array_agg(producto_id ORDER BY producto_id),
    array_agg(cantidad ORDER BY producto_id)
  INTO v_pids, v_cants
  FROM (
    SELECT producto_id, SUM(cantidad)::INT AS cantidad
    FROM public.buffet_mesa_consumos
    WHERE mesa_id = p_mesa_id
    GROUP BY producto_id
  ) c;
  IF v_pids IS NULL THEN
    RAISE EXCEPTION 'La mesa no tiene consumos registrados.';
  END IF;

  -- ── Cortesías: validar contra los consumos de la mesa ─────────────
  IF p_cortesia IS NOT NULL
     AND jsonb_typeof(p_cortesia->'items') = 'array'
     AND jsonb_array_length(p_cortesia->'items') > 0 THEN
    v_tiene_cortesia := TRUE;
    v_cort_entregado := NULLIF(TRIM(COALESCE(p_cortesia->>'entregado_por', '')), '');
    IF v_cort_entregado IS NULL THEN
      RAISE EXCEPTION 'Indicá quién recibe la cortesía.';
    END IF;
    v_cort_obs := NULLIF(TRIM(COALESCE(p_cortesia->>'observaciones', '')), '');

    -- Consolidar items de cortesía por producto.
    SELECT
      array_agg(producto_id ORDER BY producto_id),
      array_agg(cantidad ORDER BY producto_id)
    INTO v_cpids, v_ccants
    FROM (
      SELECT
        (x->>'producto_id')::BIGINT AS producto_id,
        SUM((x->>'cantidad')::INT)::INT AS cantidad
      FROM jsonb_array_elements(p_cortesia->'items') x
      GROUP BY (x->>'producto_id')::BIGINT
    ) c;

    FOR v_i IN 1..COALESCE(array_length(v_cpids, 1), 0) LOOP
      IF v_ccants[v_i] IS NULL OR v_ccants[v_i] <= 0 THEN
        RAISE EXCEPTION 'La cantidad de cortesía debe ser mayor a 0.';
      END IF;
      IF NOT (v_cpids[v_i] = ANY(v_pids)) THEN
        RAISE EXCEPTION 'La cortesía incluye un producto que la mesa no consumió.';
      END IF;
      IF v_ccants[v_i] > v_cants[array_position(v_pids, v_cpids[v_i])] THEN
        RAISE EXCEPTION 'La cortesía de un producto no puede superar lo consumido en la mesa.';
      END IF;
    END LOOP;

    -- Ítems cobrables = consumos − cortesías.
    SELECT
      array_agg(c.producto_id ORDER BY c.producto_id),
      array_agg(c.cantidad - COALESCE(ct.cantidad, 0) ORDER BY c.producto_id)
    INTO v_bpids, v_bcants
    FROM unnest(v_pids, v_cants) AS c(producto_id, cantidad)
    LEFT JOIN unnest(v_cpids, v_ccants) AS ct(producto_id, cantidad)
      ON ct.producto_id = c.producto_id
    WHERE c.cantidad - COALESCE(ct.cantidad, 0) > 0;
  ELSE
    v_bpids := v_pids;
    v_bcants := v_cants;
  END IF;

  -- Lock de productos + total a precios actuales SOLO de lo cobrable
  -- (sin tocar stock: los consumos ya lo descontaron como 'mesa_consumo').
  PERFORM 1 FROM public.productos
  WHERE id = ANY(v_pids) AND club_id = v_club_id
  ORDER BY id ASC
  FOR UPDATE;

  IF v_bpids IS NOT NULL THEN
    FOR v_i IN 1..array_length(v_bpids, 1) LOOP
      SELECT * INTO v_producto
      FROM public.productos
      WHERE id = v_bpids[v_i] AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'El producto % ya no existe en tu club.', v_bpids[v_i];
      END IF;
      IF NOT v_producto.activo THEN
        RAISE EXCEPTION 'El producto "%" está desactivado, no se puede vender.', v_producto.nombre;
      END IF;
      v_total := v_total + (v_producto.precio * v_bcants[v_i]);
    END LOOP;
  END IF;

  v_abonado := public.fn_mesa_total_cobrado(p_mesa_id);
  v_pendiente := v_total - v_abonado;

  IF v_pendiente < -0.01 THEN
    RAISE EXCEPTION
      'La mesa ya tiene $% cobrados, más que el total actual ($%). Revisá los consumos o los cobros.',
      v_abonado, v_total;
  END IF;

  -- ── Pagos del saldo restante ─────────────────────────────────────
  IF p_pagos IS NOT NULL AND jsonb_array_length(p_pagos) > 0 THEN
    IF v_pendiente <= 0.01 THEN
      RAISE EXCEPTION 'La mesa ya está paga: no hace falta registrar más cobros para cerrarla.';
    END IF;
    SELECT COALESCE(SUM((elem->>'monto')::DECIMAL), 0)
    INTO v_sum_pagos
    FROM jsonb_array_elements(p_pagos) elem;
    IF ABS(v_sum_pagos - v_pendiente) > 0.01 THEN
      RAISE EXCEPTION 'La suma de los pagos del saldo ($%) no coincide con lo pendiente ($%).',
        v_sum_pagos, v_pendiente;
    END IF;
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      IF (v_elem->>'monto')::DECIMAL <= 0 THEN
        RAISE EXCEPTION 'Cada pago parcial debe ser mayor a 0.';
      END IF;
      IF (v_elem->>'medio_pago') = 'efectivo' THEN
        v_tiene_efectivo := TRUE;
      END IF;
    END LOOP;
    IF v_tiene_efectivo THEN
      v_turno_caja_id := public.current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;
  ELSIF v_pendiente > 0.01 THEN
    -- Pago único del restante (mismo flujo que fn_cerrar_venta).
    IF p_medio_pago IS NULL THEN
      RAISE EXCEPTION 'La mesa tiene $% pendientes: elegí el medio de pago para cerrarla.', v_pendiente;
    END IF;
    IF p_cuenta_id IS NOT NULL THEN
      SELECT c.id, c.es_caja_fisica INTO v_cuenta_id, v_es_caja
      FROM public.cuentas c
      WHERE c.id = p_cuenta_id AND c.club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'La cuenta indicada no existe o no pertenece a tu club.';
      END IF;
    ELSE
      SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_cuenta_id, v_es_caja
      FROM public.medio_cuenta_default mcd
      JOIN public.cuentas c ON c.id = mcd.cuenta_id
      WHERE mcd.club_id = v_club_id AND mcd.medio_pago = p_medio_pago;
      v_es_caja := COALESCE(v_es_caja, FALSE);
      IF v_es_caja = FALSE AND p_medio_pago = 'efectivo' THEN
        SELECT c.id, TRUE INTO v_cuenta_id, v_es_caja
        FROM public.cuentas c
        WHERE c.club_id = v_club_id AND c.es_caja_fisica = TRUE AND c.activa = TRUE
        ORDER BY c.orden, c.id LIMIT 1;
      END IF;
    END IF;
    IF v_es_caja OR p_medio_pago = 'efectivo' THEN
      v_turno_caja_id := public.current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;
    v_header_cuenta := v_cuenta_id;
  END IF;

  -- ── Todo cortesía: no hay venta que crear ─────────────────────────
  IF v_bpids IS NULL THEN
    -- Registra la cortesía y cierra la mesa sin venta.
    IF v_tiene_cortesia THEN
      INSERT INTO public.cortesias (club_id, entregado_por, observaciones, usuario_id, costo_total)
      VALUES (
        v_club_id, v_cort_entregado,
        'Mesa ' || COALESCE(v_mesa.nombre, '#' || p_mesa_id::TEXT) || COALESCE(' — ' || v_cort_obs, ''),
        v_usuario_id, 0
      )
      RETURNING id INTO v_cortesia_id;

      FOR v_cort_j IN 1..array_length(v_cpids, 1) LOOP
        SELECT * INTO v_cort_prod
        FROM public.productos
        WHERE id = v_cpids[v_cort_j] AND club_id = v_club_id;
        v_cort_costo := v_cort_prod.costo;
        v_cort_sub := COALESCE(v_cort_costo, 0) * v_ccants[v_cort_j];
        v_cort_total := v_cort_total + v_cort_sub;

        INSERT INTO public.cortesia_items (
          club_id, cortesia_id, producto_id, producto_nombre,
          cantidad, costo_unitario, subtotal
        ) VALUES (
          v_club_id, v_cortesia_id, v_cpids[v_cort_j], v_cort_prod.nombre,
          v_ccants[v_cort_j], v_cort_costo, v_cort_sub
        );
      END LOOP;

      UPDATE public.cortesias SET costo_total = v_cort_total WHERE id = v_cortesia_id;
    END IF;

    UPDATE public.buffet_mesas
    SET abierta = FALSE,
        cerrada_at = NOW(),
        venta_id = NULL
    WHERE id = p_mesa_id;

    RETURN NULL;
  END IF;

  -- Medio del header: todos los medios involucrados (abonos + restante).
  SELECT COUNT(DISTINCT medio) INTO v_medios_distintos
  FROM (
    SELECT medio_pago AS medio FROM public.buffet_mesa_cobros WHERE mesa_id = p_mesa_id
    UNION
    SELECT elem->>'medio_pago' AS medio
    FROM jsonb_array_elements(COALESCE(p_pagos, '[]'::jsonb)) elem
    UNION
    SELECT p_medio_pago AS medio
    WHERE COALESCE(jsonb_array_length(p_pagos), 0) = 0 AND v_pendiente > 0.01
  ) m
  WHERE medio IS NOT NULL;

  IF v_medios_distintos > 1 THEN
    v_header_medio := 'mixto';
  ELSIF v_medios_distintos = 1 THEN
    SELECT medio INTO v_header_medio
    FROM (
      SELECT medio_pago AS medio FROM public.buffet_mesa_cobros WHERE mesa_id = p_mesa_id
      UNION
      SELECT elem->>'medio_pago' AS medio
      FROM jsonb_array_elements(COALESCE(p_pagos, '[]'::jsonb)) elem
      UNION
      SELECT p_medio_pago AS medio
      WHERE COALESCE(jsonb_array_length(p_pagos), 0) = 0 AND v_pendiente > 0.01
    ) m
    WHERE medio IS NOT NULL
    LIMIT 1;
  ELSE
    v_header_medio := COALESCE(p_medio_pago, 'otro');
  END IF;

  INSERT INTO public.ventas (
    club_id, monto_total, medio_pago, observaciones, usuario_id,
    turno_caja_id, cuenta_id, jugador_id, clave_idempotencia
  ) VALUES (
    v_club_id, v_total, v_header_medio, p_observaciones, v_usuario_id,
    v_turno_caja_id, v_header_cuenta, p_jugador_id, p_clave_idempotencia
  )
  RETURNING * INTO v_venta;

  -- venta_pagos: SOLO el saldo restante (los abonos ya tienen su fila
  -- en buffet_mesa_cobros con turno/cuenta del momento del cobro).
  IF p_pagos IS NOT NULL AND jsonb_array_length(p_pagos) > 0 THEN
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      v_elem_medio := v_elem->>'medio_pago';
      v_elem_monto := (v_elem->>'monto')::DECIMAL(12,2);
      v_elem_cuenta_id := NULL;
      v_elem_es_caja := FALSE;
      v_elem_turno := NULL;

      IF (v_elem->>'cuenta_id') IS NOT NULL THEN
        v_elem_cuenta_id := (v_elem->>'cuenta_id')::BIGINT;
        SELECT es_caja_fisica INTO v_elem_es_caja
        FROM public.cuentas WHERE id = v_elem_cuenta_id AND club_id = v_club_id;
      ELSE
        SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_elem_cuenta_id, v_elem_es_caja
        FROM public.medio_cuenta_default mcd
        JOIN public.cuentas c ON c.id = mcd.cuenta_id
        WHERE mcd.club_id = v_club_id AND mcd.medio_pago = v_elem_medio;
        IF v_elem_es_caja = FALSE AND v_elem_medio = 'efectivo' THEN
          SELECT c.id, TRUE INTO v_elem_cuenta_id, v_elem_es_caja
          FROM public.cuentas c
          WHERE c.club_id = v_club_id AND c.es_caja_fisica = TRUE AND c.activa = TRUE
          ORDER BY c.orden, c.id LIMIT 1;
        END IF;
      END IF;

      IF v_elem_es_caja OR v_elem_medio = 'efectivo' THEN
        v_elem_turno := v_turno_caja_id;
      END IF;

      INSERT INTO public.venta_pagos (
        club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
      ) VALUES (
        v_club_id, v_venta.id, v_elem_monto, v_elem_medio, v_elem_cuenta_id,
        v_elem_turno, v_usuario_id,
        COALESCE((v_elem->>'jugador_id')::BIGINT, p_jugador_id)
      );
    END LOOP;
  ELSIF v_pendiente > 0.01 THEN
    INSERT INTO public.venta_pagos (
      club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
    ) VALUES (
      v_club_id, v_venta.id, v_pendiente, p_medio_pago, v_cuenta_id,
      v_turno_caja_id, v_usuario_id, p_jugador_id
    );
  END IF;

  -- Items de la venta: SOLO lo cobrable (los cortesías van a su tabla).
  -- SIN movimientos de stock: ya salieron como 'mesa_consumo'.
  FOR v_i IN 1..array_length(v_bpids, 1) LOOP
    SELECT * INTO v_producto FROM public.productos WHERE id = v_bpids[v_i];
    INSERT INTO public.venta_items (
      club_id, venta_id, producto_id, producto_nombre,
      cantidad, precio_unitario, costo_unitario, subtotal,
      linea
    ) VALUES (
      v_club_id, v_venta.id, v_producto.id, v_producto.nombre,
      v_bcants[v_i], v_producto.precio, v_producto.costo,
      v_producto.precio * v_bcants[v_i],
      v_producto.linea
    );
  END LOOP;

  -- Cortesías del cierre: van al apartado Cortesías de Inventario con
  -- snapshot de costo. SIN movimientos_stock: el consumo ya los sacó.
  IF v_tiene_cortesia THEN
    INSERT INTO public.cortesias (club_id, entregado_por, observaciones, usuario_id, costo_total)
    VALUES (
      v_club_id, v_cort_entregado,
      'Mesa ' || COALESCE(v_mesa.nombre, '#' || p_mesa_id::TEXT) || COALESCE(' — ' || v_cort_obs, ''),
      v_usuario_id, 0
    )
    RETURNING id INTO v_cortesia_id;

    FOR v_cort_j IN 1..array_length(v_cpids, 1) LOOP
      SELECT * INTO v_cort_prod
      FROM public.productos
      WHERE id = v_cpids[v_cort_j] AND club_id = v_club_id;
      v_cort_costo := v_cort_prod.costo;
      v_cort_sub := COALESCE(v_cort_costo, 0) * v_ccants[v_cort_j];
      v_cort_total := v_cort_total + v_cort_sub;

      INSERT INTO public.cortesia_items (
        club_id, cortesia_id, producto_id, producto_nombre,
        cantidad, costo_unitario, subtotal
      ) VALUES (
        v_club_id, v_cortesia_id, v_cpids[v_cort_j], v_cort_prod.nombre,
        v_ccants[v_cort_j], v_cort_costo, v_cort_sub
      );
    END LOOP;

    UPDATE public.cortesias SET costo_total = v_cort_total WHERE id = v_cortesia_id;
  END IF;

  -- Backfill venta_id en los abonos + cierre de la mesa.
  UPDATE public.buffet_mesa_cobros SET venta_id = v_venta.id WHERE mesa_id = p_mesa_id;
  UPDATE public.buffet_mesas
  SET abierta = FALSE,
      cerrada_at = NOW(),
      venta_id = v_venta.id
  WHERE id = p_mesa_id;

  RETURN v_venta;
END;
$$;

COMMENT ON FUNCTION public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB, JSONB, TEXT) IS
  'Cierra una mesa buffet: venta por el total COBRABLE de consumos (los
   ítems marcados en p_cortesia van a cortesias/cortesia_items sin
   cobro ni stock extra) y venta_pagos solo por el saldo restante tras
   los abonos de buffet_mesa_cobros. p_clave_idempotencia evita ventas
   duplicadas por doble submit. 0188 + 0203.';

GRANT EXECUTE ON FUNCTION public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB, JSONB, TEXT)
  TO authenticated;
REVOKE ALL ON FUNCTION public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB, JSONB, TEXT)
  FROM PUBLIC;

-- ── 4. Cortesías en venta de mostrador (fn_cerrar_venta) ────────────────────
-- Las tablas cortesias/cortesia_items no tienen policy de INSERT para
-- authenticated (0185: solo vía RPC). Este helper SECURITY DEFINER inserta
-- cabecera + items + movimientos_stock fuente='cortesia' y lo invoca
-- fn_cerrar_venta DENTRO de su transacción → todo atómico.
-- A diferencia de la mesa, acá el stock de los ítems de cortesía todavía
-- no se descontó: el helper genera el movimiento 'cortesia' (negativo)
-- linkeado a la venta para trazabilidad.

CREATE OR REPLACE FUNCTION public.fn_registrar_cortesia_core(
  p_cortesia JSONB,          -- {"entregado_por","observaciones","items":[{producto_id,cantidad}]}
  p_venta_id BIGINT DEFAULT NULL
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_cortesia_id BIGINT;
  v_entregado TEXT;
  v_obs TEXT;
  v_item JSONB;
  v_producto_id BIGINT;
  v_cantidad INT;
  v_producto public.productos;
  v_stock_actual INT;
  v_costo_unit NUMERIC(12,2);
  v_subtotal NUMERIC(12,2);
  v_costo_total NUMERIC(12,2) := 0;
  v_venta_ref TEXT;
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar')
     AND NOT has_user_permission('inventario', 'editar')
     AND current_user_rol() NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para registrar cortesías.';
  END IF;

  IF p_cortesia IS NULL
     OR jsonb_typeof(p_cortesia->'items') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_cortesia->'items') = 0 THEN
    RETURN NULL;
  END IF;

  v_entregado := NULLIF(TRIM(COALESCE(p_cortesia->>'entregado_por', '')), '');
  IF v_entregado IS NULL THEN
    RAISE EXCEPTION 'Indicá quién recibe la cortesía.';
  END IF;
  v_obs := NULLIF(TRIM(COALESCE(p_cortesia->>'observaciones', '')), '');
  v_venta_ref := CASE WHEN p_venta_id IS NOT NULL
                      THEN ' (venta #' || p_venta_id || ')' ELSE '' END;

  -- Validar stock de TODOS los items antes de escribir (misma regla que
  -- fn_registrar_cortesia). Como corre dentro de fn_cerrar_venta, el
  -- stock ya refleja los movimientos 'venta' de esta misma transacción:
  -- la suma venta+cortesía nunca supera lo disponible.
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_cortesia->'items')
  LOOP
    v_producto_id := (v_item->>'producto_id')::BIGINT;
    v_cantidad := (v_item->>'cantidad')::INT;
    IF v_producto_id IS NULL OR v_cantidad IS NULL OR v_cantidad <= 0 THEN
      RAISE EXCEPTION 'Cada item de cortesía necesita producto_id y una cantidad mayor a 0.';
    END IF;

    SELECT * INTO v_producto
    FROM public.productos
    WHERE id = v_producto_id AND club_id = v_club_id AND activo = TRUE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El producto % no existe, está inactivo o no es de tu club.', v_producto_id;
    END IF;

    SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock_actual
    FROM public.movimientos_stock
    WHERE producto_id = v_producto_id;
    IF v_stock_actual < v_cantidad THEN
      RAISE EXCEPTION
        'Stock insuficiente para "%": hay %, se regalan %.',
        v_producto.nombre, v_stock_actual, v_cantidad;
    END IF;
  END LOOP;

  INSERT INTO public.cortesias (club_id, entregado_por, observaciones, usuario_id, costo_total)
  VALUES (v_club_id, v_entregado, v_obs, v_usuario_id, 0)
  RETURNING id INTO v_cortesia_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_cortesia->'items')
  LOOP
    v_producto_id := (v_item->>'producto_id')::BIGINT;
    v_cantidad := (v_item->>'cantidad')::INT;

    SELECT * INTO v_producto
    FROM public.productos
    WHERE id = v_producto_id AND club_id = v_club_id;

    v_costo_unit := v_producto.costo;
    v_subtotal := COALESCE(v_costo_unit, 0) * v_cantidad;
    v_costo_total := v_costo_total + v_subtotal;

    INSERT INTO public.cortesia_items (
      club_id, cortesia_id, producto_id, producto_nombre,
      cantidad, costo_unitario, subtotal
    ) VALUES (
      v_club_id, v_cortesia_id, v_producto_id, v_producto.nombre,
      v_cantidad, v_costo_unit, v_subtotal
    );

    INSERT INTO public.movimientos_stock (
      club_id, producto_id, cantidad, fuente, cortesia_id, venta_id,
      observaciones, usuario_id
    ) VALUES (
      v_club_id, v_producto_id, -v_cantidad, 'cortesia', v_cortesia_id,
      p_venta_id,
      'Cortesía en venta' || v_venta_ref || ' — entregada por ' || v_entregado,
      v_usuario_id
    );
  END LOOP;

  UPDATE public.cortesias SET costo_total = v_costo_total WHERE id = v_cortesia_id;
  RETURN v_cortesia_id;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_registrar_cortesia_core(JSONB, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_registrar_cortesia_core(JSONB, BIGINT) TO authenticated;

-- fn_cerrar_venta (mostrador): misma firma de 0130 + p_cortesia JSONB.
-- Los ítems de p_items son SOLO los cobrados; los de p_cortesia van al
-- apartado Cortesías con descuento de stock, en la misma transacción.
DROP FUNCTION IF EXISTS public.fn_cerrar_venta(JSONB, VARCHAR, TEXT, BIGINT, BIGINT, JSONB);
DROP FUNCTION IF EXISTS public.fn_cerrar_venta(JSONB, VARCHAR, TEXT, BIGINT, BIGINT, JSONB, JSONB);

CREATE OR REPLACE FUNCTION public.fn_cerrar_venta(
  p_items JSONB,
  p_medio_pago VARCHAR,
  p_observaciones TEXT,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_jugador_id BIGINT DEFAULT NULL,
  p_pagos JSONB DEFAULT NULL,
  p_cortesia JSONB DEFAULT NULL,
  p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS ventas
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_venta ventas;
  v_producto productos;
  v_stock INT;
  v_total DECIMAL(12,2) := 0;
  v_pids BIGINT[];
  v_cants INT[];
  v_i INT;
  v_turno_caja_id BIGINT := NULL;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  v_sum_pagos DECIMAL(12,2) := 0;
  v_elem JSONB;
  v_elem_medio VARCHAR(30);
  v_elem_monto DECIMAL(12,2);
  v_elem_cuenta_id BIGINT;
  v_elem_es_caja BOOLEAN;
  v_elem_turno_caja_id BIGINT;
  v_tiene_efectivo BOOLEAN := FALSE;
  v_medios_distintos INT;
  v_header_medio VARCHAR(30);
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'La venta tiene que tener al menos un producto.';
  END IF;

  -- Idempotencia (0203): un retry/doble submit con la misma clave
  -- devuelve la venta ya creada en vez de duplicar el cobro.
  IF p_clave_idempotencia IS NOT NULL THEN
    SELECT * INTO v_venta
    FROM public.ventas
    WHERE club_id = v_club_id AND clave_idempotencia = p_clave_idempotencia;
    IF FOUND THEN
      RETURN v_venta;
    END IF;
  END IF;

  -- ── Consolidar ítems duplicados por producto_id ────────────────────
  SELECT
    array_agg(producto_id ORDER BY producto_id),
    array_agg(cantidad ORDER BY producto_id)
  INTO v_pids, v_cants
  FROM (
    SELECT
      (x->>'producto_id')::BIGINT AS producto_id,
      SUM((x->>'cantidad')::INT)::INT AS cantidad
    FROM jsonb_array_elements(p_items) x
    GROUP BY (x->>'producto_id')::BIGINT
  ) c;

  FOR v_i IN 1..array_length(v_pids, 1) LOOP
    IF v_cants[v_i] IS NULL OR v_cants[v_i] <= 0 THEN
      RAISE EXCEPTION 'La cantidad debe ser mayor a 0.';
    END IF;
  END LOOP;

  -- ── Lock exclusivo de los productos involucrados ───────────────────
  PERFORM 1 FROM productos
  WHERE id = ANY(v_pids) AND club_id = v_club_id
  ORDER BY id ASC
  FOR UPDATE;

  -- ── Validar stock y acumular total ─────────────────────────────────
  FOR v_i IN 1..array_length(v_pids, 1) LOOP
    SELECT * INTO v_producto
    FROM productos
    WHERE id = v_pids[v_i] AND club_id = v_club_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El producto seleccionado no existe o no pertenece a tu club.';
    END IF;

    IF NOT v_producto.activo THEN
      RAISE EXCEPTION 'El producto "%" está desactivado, no se puede vender.', v_producto.nombre;
    END IF;

    SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock
    FROM movimientos_stock
    WHERE producto_id = v_producto.id;

    IF v_stock < v_cants[v_i] THEN
      RAISE EXCEPTION 'Stock insuficiente de "%": hay % unidades, querés vender %.',
        v_producto.nombre, v_stock, v_cants[v_i];
    END IF;

    v_total := v_total + (v_producto.precio * v_cants[v_i]);
  END LOOP;

  -- ── GESTIÓN DE PAGOS (Mixto o Único) ───────────────────────────────
  IF p_pagos IS NOT NULL AND jsonb_array_length(p_pagos) > 0 THEN
    -- Validación de suma exacta
    SELECT COALESCE(SUM((elem->>'monto')::DECIMAL), 0)
    INTO v_sum_pagos
    FROM jsonb_array_elements(p_pagos) elem;

    IF ABS(v_sum_pagos - v_total) > 0.01 THEN
      RAISE EXCEPTION 'La suma de los pagos ($%) no coincide con el total de la venta ($%).',
        v_sum_pagos, v_total;
    END IF;

    -- Verificar si algún pago involucra efectivo o caja física
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      v_elem_medio := v_elem->>'medio_pago';
      IF v_elem_medio = 'efectivo' THEN
        v_tiene_efectivo := TRUE;
      END IF;
    END LOOP;

    IF v_tiene_efectivo THEN
      v_turno_caja_id := current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;

    -- Calcular medio del header
    SELECT COUNT(DISTINCT elem->>'medio_pago') INTO v_medios_distintos
    FROM jsonb_array_elements(p_pagos) elem;

    IF v_medios_distintos = 1 THEN
      SELECT elem->>'medio_pago' INTO v_header_medio
      FROM jsonb_array_elements(p_pagos) elem LIMIT 1;
    ELSE
      v_header_medio := 'mixto';
    END IF;

    -- Insertar Cabecera de Venta
    INSERT INTO ventas (
      club_id, monto_total, medio_pago, observaciones, usuario_id,
      turno_caja_id, cuenta_id, jugador_id, clave_idempotencia
    ) VALUES (
      v_club_id, v_total, v_header_medio, p_observaciones, v_usuario_id,
      v_turno_caja_id, p_cuenta_id, p_jugador_id, p_clave_idempotencia
    )
    RETURNING * INTO v_venta;

    -- Insertar cada pago en venta_pagos
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      v_elem_medio := v_elem->>'medio_pago';
      v_elem_monto := (v_elem->>'monto')::DECIMAL(12,2);
      v_elem_cuenta_id := NULL;
      v_elem_es_caja := FALSE;
      v_elem_turno_caja_id := NULL;

      IF v_elem_monto <= 0 THEN
        RAISE EXCEPTION 'Cada pago parcial debe ser mayor a 0.';
      END IF;

      -- Resolver cuenta para este pago parcial
      IF (v_elem->>'cuenta_id') IS NOT NULL THEN
        v_elem_cuenta_id := (v_elem->>'cuenta_id')::BIGINT;
        SELECT es_caja_fisica INTO v_elem_es_caja
        FROM cuentas WHERE id = v_elem_cuenta_id AND club_id = v_club_id;
      ELSE
        SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_elem_cuenta_id, v_elem_es_caja
        FROM medio_cuenta_default mcd
        JOIN cuentas c ON c.id = mcd.cuenta_id
        WHERE mcd.club_id = v_club_id AND mcd.medio_pago = v_elem_medio;
      END IF;

      IF v_elem_es_caja OR v_elem_medio = 'efectivo' THEN
        v_elem_turno_caja_id := v_turno_caja_id;
      END IF;

      INSERT INTO venta_pagos (
        club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
      ) VALUES (
        v_club_id, v_venta.id, v_elem_monto, v_elem_medio, v_elem_cuenta_id, v_elem_turno_caja_id, v_usuario_id,
        COALESCE((v_elem->>'jugador_id')::BIGINT, p_jugador_id)
      );
    END LOOP;

  ELSE
    -- PAGO ÚNICO (Flujo estándar)
    IF p_medio_pago IS NULL THEN
      RAISE EXCEPTION 'El medio de pago es obligatorio.';
    END IF;

    IF p_cuenta_id IS NOT NULL THEN
      SELECT es_caja_fisica INTO v_es_caja
      FROM cuentas WHERE id = p_cuenta_id AND club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'La cuenta indicada no existe o no pertenece a tu club.';
      END IF;
      v_cuenta_id := p_cuenta_id;
    ELSE
      SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_cuenta_id, v_es_caja
      FROM medio_cuenta_default mcd
      JOIN cuentas c ON c.id = mcd.cuenta_id
      WHERE mcd.club_id = v_club_id AND mcd.medio_pago = p_medio_pago;
    END IF;
    v_es_caja := COALESCE(v_es_caja, FALSE);

    IF v_es_caja OR p_medio_pago = 'efectivo' THEN
      v_turno_caja_id := current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;

    INSERT INTO ventas (
      club_id, monto_total, medio_pago, observaciones, usuario_id,
      turno_caja_id, cuenta_id, jugador_id, clave_idempotencia
    ) VALUES (
      v_club_id, v_total, p_medio_pago, p_observaciones, v_usuario_id,
      v_turno_caja_id, v_cuenta_id, p_jugador_id, p_clave_idempotencia
    )
    RETURNING * INTO v_venta;

    -- Insertar el registro correspondiente en venta_pagos
    INSERT INTO venta_pagos (
      club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
    ) VALUES (
      v_club_id, v_venta.id, v_total, p_medio_pago, v_cuenta_id, v_turno_caja_id, v_usuario_id, p_jugador_id
    );
  END IF;

  -- ── Items de venta y movimientos de stock ──────────────────────────
  FOR v_i IN 1..array_length(v_pids, 1) LOOP
    SELECT * INTO v_producto FROM productos WHERE id = v_pids[v_i];

    INSERT INTO venta_items (
      club_id, venta_id, producto_id, producto_nombre,
      cantidad, precio_unitario, costo_unitario, subtotal,
      linea
    ) VALUES (
      v_club_id, v_venta.id, v_producto.id, v_producto.nombre,
      v_cants[v_i], v_producto.precio, v_producto.costo,
      v_producto.precio * v_cants[v_i],
      v_producto.linea
    );

    INSERT INTO movimientos_stock (
      club_id, producto_id, cantidad, fuente, venta_id, usuario_id
    ) VALUES (
      v_club_id, v_producto.id, -v_cants[v_i], 'venta', v_venta.id, v_usuario_id
    );
  END LOOP;

  -- ── Cortesías del cierre (0203): mismo transaction → atómico ───────
  -- fn_registrar_cortesia_core valida stock (ya descontada la parte
  -- vendida), inserta cortesias/cortesia_items y movimientos
  -- fuente='cortesia' linkeados a la venta.
  PERFORM public.fn_registrar_cortesia_core(p_cortesia, v_venta.id);

  RETURN v_venta;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_venta(JSONB, VARCHAR, TEXT, BIGINT, BIGINT, JSONB, JSONB, TEXT) TO authenticated;

COMMENT ON FUNCTION public.fn_cerrar_venta(JSONB, VARCHAR, TEXT, BIGINT, BIGINT, JSONB, JSONB, TEXT) IS
  'Cierra una venta de mostrador: p_items son los ítems COBRADOS; los de
   p_cortesia (0203) van a cortesias/cortesia_items con descuento de
   stock fuente=cortesia en la misma transacción. p_clave_idempotencia
   evita ventas duplicadas por doble submit. 0130 + 0203.';

COMMIT;

NOTIFY pgrst, 'reload schema';
