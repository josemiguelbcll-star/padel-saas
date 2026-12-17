-- ============================================================================
-- 0210_cuenta_corriente_turnos.sql
-- Cuenta corriente de jugadores: los turnos pueden "cobrarse" a la CC del
-- jugador (su parte de alquiler + consumos queda debiendo en la CC en vez de
-- pagarse en el momento) y después se cobra mensual contra una cuenta del
-- club, con historial completo.
--
-- Modelo:
--   - jugadores.cuenta_corriente_activa: flag por ficha. Sólo los jugadores
--     con ficha (reserva_jugadores.jugador_id) pueden usar CC; invitados y
--     anónimos no.
--   - fn_cobrar_persona_turno con medio_pago='cuenta_corriente': inserta el
--     reserva_pagos como siempre (la deuda del turno queda SALDADA — el
--     dinero no entró pero la obligación se movió) y además un cargo en
--     cuenta_corriente_movimientos. cuenta_id/turno_caja_id quedan NULL:
--     no impacta cuentas ni caja.
--   - fn_cobrar_cuenta_corriente: registra el pago real (cuenta destino,
--     caja si es efectivo) como movimiento tipo='pago' en el ledger.
--   - Saldo CC = SUM(cargos) - SUM(pagos), sólo activo=TRUE.
--   - fn_anular_movimiento_cc: anula un cargo (reabre la deuda del turno
--     vía fn_eliminar_pago_reserva) o un pago (mismas reglas de caja
--     cerrada que fn_anular_cobro).
--   - Trigger AFTER DELETE en reserva_pagos: si se borra un pago
--     'cuenta_corriente' por cualquier camino, el cargo CC se anula solo
--     (no puede quedar deuda en los dos lados ni en ninguno).
--   - Libro mayor y arqueo de caja incluyen los pagos CC (tipo='pago').
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Flag en jugadores + CHECK de medio_pago en reserva_pagos
-- ============================================================================
ALTER TABLE public.jugadores
  ADD COLUMN IF NOT EXISTS cuenta_corriente_activa BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.jugadores.cuenta_corriente_activa IS
  '0210: si TRUE, los turnos de este jugador pueden cobrarse "a cuenta '
  'corriente" (su deuda pasa al ledger cuenta_corriente_movimientos y se '
  'cobra después). Los invitados/anónimos no tienen CC.';

-- El CHECK original (0004) sólo admitía 5 medios; la RPC ya validaba una
-- lista más amplia pero la tabla rechazaba 'cuenta_corriente'.
ALTER TABLE public.reserva_pagos
  DROP CONSTRAINT IF EXISTS reserva_pagos_medio_pago_check;
ALTER TABLE public.reserva_pagos
  ADD CONSTRAINT reserva_pagos_medio_pago_check
  CHECK (medio_pago IN ('efectivo','transferencia','mp','mercadopago','mercado_pago','tarjeta','cuenta_corriente','deposito','otro'));

-- ============================================================================
-- 2. Ledger de cuenta corriente
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.cuenta_corriente_movimientos (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  jugador_id BIGINT NOT NULL REFERENCES public.jugadores(id),
  tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('cargo','pago')),
  monto DECIMAL(12,2) NOT NULL CHECK (monto > 0),
  -- Referencia legible, ej. 'Turno 12/01 18:00–19:30 · Cancha 1'.
  concepto TEXT,
  -- Trazabilidad del cargo (de dónde salió la deuda). SIN FK: el historial
  -- debe sobrevivir aunque se borre el pago del turno o la persona.
  reserva_id BIGINT,
  reserva_jugador_id BIGINT,
  reserva_pago_id BIGINT,
  -- Sólo pagos: medio/cuenta/caja donde entró la plata.
  medio_pago VARCHAR(30),
  cuenta_id BIGINT REFERENCES public.cuentas(id) ON DELETE SET NULL,
  turno_caja_id BIGINT,
  usuario_id UUID,
  observaciones TEXT,
  -- Anulación lógica (append-only de hecho; activo=FALSE la excluye de
  -- saldos y libros). Campos de auditoría del que anuló.
  activo BOOLEAN NOT NULL DEFAULT TRUE,
  anulado_motivo TEXT,
  anulado_por UUID,
  anulado_en TIMESTAMPTZ,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cc_mov_jugador
  ON public.cuenta_corriente_movimientos (club_id, jugador_id, fecha_hora);
CREATE INDEX IF NOT EXISTS idx_cc_mov_reserva_pago
  ON public.cuenta_corriente_movimientos (reserva_pago_id)
  WHERE reserva_pago_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cc_mov_cuenta
  ON public.cuenta_corriente_movimientos (cuenta_id)
  WHERE tipo = 'pago' AND cuenta_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cc_mov_caja
  ON public.cuenta_corriente_movimientos (turno_caja_id)
  WHERE turno_caja_id IS NOT NULL;

ALTER TABLE public.cuenta_corriente_movimientos ENABLE ROW LEVEL SECURITY;

CREATE POLICY "cc_movimientos_select"
ON public.cuenta_corriente_movimientos FOR SELECT TO authenticated
USING (club_id = current_club_id());

CREATE POLICY "cc_movimientos_insert"
ON public.cuenta_corriente_movimientos FOR INSERT TO authenticated
WITH CHECK (club_id = current_club_id());
-- Sin políticas UPDATE/DELETE: el ledger sólo se modifica vía las RPCs
-- (SECURITY DEFINER) que validan reglas de negocio.

-- Saldo neto por jugador (sólo activos). La usa la UI para badges.
CREATE OR REPLACE VIEW public.v_cuenta_corriente_saldos
WITH (security_invoker = true) AS
SELECT m.club_id,
       m.jugador_id,
       SUM(CASE WHEN m.tipo = 'cargo' THEN m.monto ELSE -m.monto END)
         AS saldo
FROM public.cuenta_corriente_movimientos m
WHERE m.activo = TRUE
GROUP BY m.club_id, m.jugador_id
HAVING SUM(CASE WHEN m.tipo = 'cargo' THEN m.monto ELSE -m.monto END) <> 0;

COMMENT ON VIEW public.v_cuenta_corriente_saldos IS
  '0210: saldo neto de cuenta corriente por jugador (cargos - pagos, sólo '
  'movimientos activos). Negativo = el jugador tiene saldo a favor.';

-- ============================================================================
-- 3. fn_cobrar_persona_turno — idéntica a 0150 salvo la rama 'cuenta_corriente'
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cobrar_persona_turno(
  p_reserva_jugador_id BIGINT,
  p_medio_pago VARCHAR,
  p_observaciones TEXT,
  p_monto_esperado DECIMAL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_monto DECIMAL DEFAULT NULL
)
RETURNS public.reserva_pagos
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_persona public.reserva_jugadores;
  v_reserva public.reservas;
  v_cantidad_jugadores INT;
  v_cantidad_personas INT;
  v_cant_jug_sin_fija INT;
  v_alquiler_fijado DECIMAL(12,2);
  v_consumo_fijado DECIMAL(12,2);
  v_total_consumos_partido DECIMAL(12,2);
  v_total_consumos_general DECIMAL(12,2);
  v_total_consumos DECIMAL(12,2);
  v_total_a_cobrar DECIMAL(12,2);
  v_total_cobrado DECIMAL(12,2);
  v_saldo_global_restante DECIMAL(12,2);
  v_alquiler_restante_global DECIMAL(12,2);
  v_consumo_restante_global DECIMAL(12,2);
  v_parte_alquiler DECIMAL(12,2);
  v_parte_consumo_partido DECIMAL(12,2);
  v_parte_consumo_general DECIMAL(12,2);
  v_parte_consumo DECIMAL(12,2);
  v_ya_pagado_alquiler DECIMAL(12,2);
  v_ya_pagado_consumo DECIMAL(12,2);
  v_saldo_alquiler DECIMAL(12,2);
  v_saldo_consumo DECIMAL(12,2);
  v_saldo_completo DECIMAL(12,2);
  v_monto_cobrado DECIMAL(12,2);
  v_monto_aplicado DECIMAL(12,2);
  v_cobro_alquiler DECIMAL(12,2);
  v_cobro_consumo DECIMAL(12,2);
  v_nuevo_monto_pagado DECIMAL(12,2);
  v_nuevo_estado VARCHAR(20);
  v_pago public.reserva_pagos;
  v_turno_caja_id BIGINT := NULL;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  -- 0210: cuenta corriente
  v_cc_activa BOOLEAN;
  v_concepto_cc TEXT;
BEGIN
  v_club_id := public.current_club_id();
  v_usuario_id := auth.uid();
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF p_medio_pago IS NULL OR p_medio_pago NOT IN
    ('efectivo','transferencia','mp','mercadopago','mercado_pago','tarjeta','cuenta_corriente','deposito','otro') THEN
    RAISE EXCEPTION 'El medio de pago es obligatorio y debe ser válido.';
  END IF;

  SELECT * INTO v_persona
  FROM public.reserva_jugadores
  WHERE id = p_reserva_jugador_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró la persona asociada al turno.';
  END IF;

  SELECT * INTO v_reserva
  FROM public.reservas
  WHERE id = v_persona.reserva_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND OR v_reserva.estado = 'cancelada' THEN
    RAISE EXCEPTION 'No se puede cobrar un turno inexistente o cancelado.';
  END IF;

  -- 0210: 'cuenta_corriente' no mueve plata — sin cuenta destino ni caja.
  IF p_medio_pago = 'cuenta_corriente' THEN
    v_cuenta_id := NULL;
    v_es_caja := FALSE;
  ELSIF p_cuenta_id IS NOT NULL THEN
    SELECT es_caja_fisica INTO v_es_caja
    FROM public.cuentas WHERE id = p_cuenta_id AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La cuenta indicada no existe o no pertenece a tu club.';
    END IF;
    v_cuenta_id := p_cuenta_id;
  ELSE
    SELECT mcd.cuenta_id, c.es_caja_fisica
      INTO v_cuenta_id, v_es_caja
    FROM public.medio_cuenta_default mcd
    JOIN public.cuentas c ON c.id = mcd.cuenta_id
    WHERE mcd.club_id = v_club_id AND mcd.medio_pago = p_medio_pago;
  END IF;
  IF COALESCE(v_es_caja, FALSE) THEN
    v_turno_caja_id := public.current_club_caja_abierta();
    IF v_turno_caja_id IS NULL THEN
      RAISE EXCEPTION 'No hay una caja abierta para recibir efectivo.';
    END IF;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE tipo = 'jugador'),
    COUNT(*),
    COUNT(*) FILTER (WHERE tipo = 'jugador' AND cuota_fija IS NULL),
    COALESCE(SUM(CASE WHEN tipo = 'jugador' AND cuota_fija IS NOT NULL
      THEN LEAST(cuota_fija, v_reserva.monto_total) ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN cuota_fija IS NOT NULL
      THEN GREATEST(0, cuota_fija - CASE WHEN tipo = 'jugador'
        THEN LEAST(cuota_fija, v_reserva.monto_total) ELSE 0 END) ELSE 0 END), 0)
  INTO v_cantidad_jugadores, v_cantidad_personas, v_cant_jug_sin_fija,
       v_alquiler_fijado, v_consumo_fijado
  FROM public.reserva_jugadores
  WHERE reserva_id = v_persona.reserva_id;

  SELECT
    COALESCE(SUM(subtotal) FILTER (WHERE tipo_reparto = 'partido'), 0),
    COALESCE(SUM(subtotal) FILTER (WHERE tipo_reparto = 'general'), 0),
    COALESCE(SUM(subtotal), 0)
  INTO v_total_consumos_partido, v_total_consumos_general, v_total_consumos
  FROM public.reserva_consumos
  WHERE reserva_id = v_persona.reserva_id;

  v_total_a_cobrar := v_reserva.monto_total + v_total_consumos;
  SELECT COALESCE(SUM(monto), 0) INTO v_total_cobrado
  FROM public.reserva_pagos WHERE reserva_id = v_persona.reserva_id;
  v_saldo_global_restante := GREATEST(0, v_total_a_cobrar - v_total_cobrado);
  IF v_saldo_global_restante <= 0 THEN
    RAISE EXCEPTION 'El turno ya está saldado. No queda importe pendiente.';
  END IF;

  SELECT GREATEST(0, v_reserva.monto_total - COALESCE(SUM(monto_alquiler), 0))
    INTO v_alquiler_restante_global
  FROM public.reserva_pagos
  WHERE reserva_id = v_persona.reserva_id;
  SELECT GREATEST(0, v_total_consumos - COALESCE(SUM(monto_consumo), 0))
    INTO v_consumo_restante_global
  FROM public.reserva_pagos
  WHERE reserva_id = v_persona.reserva_id;

  IF v_persona.cuota_fija IS NOT NULL THEN
    v_parte_alquiler := CASE WHEN v_persona.tipo = 'jugador'
      THEN LEAST(v_persona.cuota_fija, v_reserva.monto_total) ELSE 0 END;
    v_parte_consumo := GREATEST(0, v_persona.cuota_fija - v_parte_alquiler);
  ELSE
    v_parte_alquiler := CASE
      WHEN v_persona.tipo = 'jugador' AND v_cant_jug_sin_fija > 0
      THEN ROUND(GREATEST(0, v_reserva.monto_total - v_alquiler_fijado) / v_cant_jug_sin_fija, 2)
      ELSE 0
    END;
    v_parte_consumo_partido := CASE
      WHEN v_cantidad_jugadores > 0 AND v_total_consumos_partido > 0 AND v_persona.tipo = 'jugador'
      THEN ROUND(v_total_consumos_partido / v_cantidad_jugadores, 2) ELSE 0
    END;
    v_parte_consumo_general := CASE
      WHEN v_cantidad_personas > 0 AND v_total_consumos_general > 0
      THEN ROUND(v_total_consumos_general / v_cantidad_personas, 2) ELSE 0
    END;
    v_parte_consumo := CASE WHEN v_persona.tipo = 'jugador'
      THEN v_parte_consumo_partido + v_parte_consumo_general
      ELSE v_parte_consumo_general END;
  END IF;

  SELECT COALESCE(SUM(monto_alquiler), 0), COALESCE(SUM(monto_consumo), 0)
    INTO v_ya_pagado_alquiler, v_ya_pagado_consumo
  FROM public.reserva_pagos
  WHERE reserva_jugador_id = p_reserva_jugador_id;
  v_saldo_alquiler := GREATEST(0,
    CASE WHEN v_persona.tipo = 'jugador' THEN v_parte_alquiler ELSE 0 END - v_ya_pagado_alquiler);
  v_saldo_consumo := GREATEST(0, v_parte_consumo - v_ya_pagado_consumo);
  v_saldo_completo := LEAST(v_saldo_alquiler + v_saldo_consumo, v_saldo_global_restante);

  IF p_monto IS NULL THEN
    IF v_saldo_completo <= 0 THEN
      RAISE EXCEPTION 'Esta persona no tiene saldo pendiente por cobrar.';
    END IF;
    v_monto_cobrado := v_saldo_completo;
  ELSE
    IF p_monto <= 0 THEN
      RAISE EXCEPTION 'El monto a cobrar debe ser mayor a 0.';
    END IF;
    v_monto_cobrado := p_monto;
  END IF;

  -- Preserve the existing rent-first allocation, and route only the amount
  -- above the remaining turn balance to court revenue.
  v_monto_aplicado := LEAST(v_monto_cobrado, v_saldo_global_restante);
  v_cobro_alquiler := LEAST(v_monto_aplicado, v_alquiler_restante_global);
  v_cobro_consumo := LEAST(
    GREATEST(0, v_monto_aplicado - v_cobro_alquiler),
    v_consumo_restante_global
  );
  v_cobro_alquiler := v_monto_cobrado - v_cobro_consumo;

  INSERT INTO public.reserva_pagos (
    club_id, reserva_id, monto, medio_pago, tipo, usuario_id, observaciones,
    jugador_id, reserva_jugador_id, monto_alquiler, monto_consumo,
    cuenta_id, turno_caja_id
  ) VALUES (
    v_club_id, v_persona.reserva_id, v_monto_cobrado, p_medio_pago, 'pago',
    v_usuario_id, p_observaciones, v_persona.jugador_id, p_reserva_jugador_id,
    v_cobro_alquiler, v_cobro_consumo, v_cuenta_id, v_turno_caja_id
  ) RETURNING * INTO v_pago;

  -- 0210: cobro "a cuenta corriente". La deuda del turno queda saldada
  -- (reserva_pagos cuenta como pago) pero la plata no entró a ninguna
  -- cuenta: se registra el cargo en el ledger de la CC del jugador.
  -- Si la validación falla, la excepción revierte TODO (pago incluido).
  IF p_medio_pago = 'cuenta_corriente' THEN
    IF v_persona.jugador_id IS NULL THEN
      RAISE EXCEPTION
        'Sólo se puede pasar a cuenta corriente a una persona con ficha de jugador.';
    END IF;
    SELECT j.cuenta_corriente_activa INTO v_cc_activa
    FROM public.jugadores j
    WHERE j.id = v_persona.jugador_id AND j.club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La ficha del jugador no existe o no pertenece a tu club.';
    END IF;
    IF NOT COALESCE(v_cc_activa, FALSE) THEN
      RAISE EXCEPTION
        'Este jugador no tiene cuenta corriente activa. Actívala en su ficha para usar este medio de pago.';
    END IF;

    SELECT 'Turno ' || TO_CHAR(r.fecha, 'DD/MM')
           || ' ' || TO_CHAR(r.hora_inicio, 'HH24:MI')
           || COALESCE('–' || TO_CHAR(r.hora_fin, 'HH24:MI'), '')
           || COALESCE(' · ' || ch.nombre, '')
      INTO v_concepto_cc
    FROM public.reservas r
    LEFT JOIN public.canchas ch ON ch.id = r.cancha_id
    WHERE r.id = v_persona.reserva_id;

    INSERT INTO public.cuenta_corriente_movimientos (
      club_id, jugador_id, tipo, monto, concepto,
      reserva_id, reserva_jugador_id, reserva_pago_id,
      medio_pago, cuenta_id, turno_caja_id, usuario_id, observaciones
    ) VALUES (
      v_club_id, v_persona.jugador_id, 'cargo', v_monto_cobrado, v_concepto_cc,
      v_persona.reserva_id, p_reserva_jugador_id, v_pago.id,
      p_medio_pago, NULL, NULL, v_usuario_id, p_observaciones
    );
  END IF;

  IF v_ya_pagado_alquiler + v_ya_pagado_consumo + v_monto_cobrado
      >= v_parte_alquiler + v_parte_consumo THEN
    UPDATE public.reserva_jugadores
    SET cuota_fija = COALESCE(cuota_fija,
      v_parte_alquiler + v_parte_consumo)
    WHERE id = p_reserva_jugador_id;
  END IF;

  SELECT COALESCE(SUM(monto_alquiler), 0) INTO v_nuevo_monto_pagado
  FROM public.reserva_pagos
  WHERE reserva_id = v_persona.reserva_id;
  v_nuevo_estado := CASE
    WHEN v_nuevo_monto_pagado >= v_reserva.monto_total THEN 'pagada'
    WHEN v_nuevo_monto_pagado > 0 THEN 'senada'
    ELSE v_reserva.estado
  END;
  UPDATE public.reservas
  SET monto_pagado = LEAST(v_reserva.monto_total, v_nuevo_monto_pagado),
      estado = CASE WHEN v_reserva.estado = 'cancelada' THEN 'cancelada' ELSE v_nuevo_estado END
  WHERE id = v_persona.reserva_id;

  RETURN v_pago;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cobrar_persona_turno(BIGINT, VARCHAR, TEXT, DECIMAL, BIGINT, DECIMAL)
  TO authenticated;

-- ============================================================================
-- 4. fn_cobrar_cuenta_corriente — el jugador paga su deuda acumulada
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cobrar_cuenta_corriente(
  p_jugador_id BIGINT,
  p_monto DECIMAL DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS public.cuenta_corriente_movimientos
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_jugador public.jugadores;
  v_saldo DECIMAL(12,2);
  v_monto DECIMAL(12,2);
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  v_turno_caja_id BIGINT := NULL;
  v_medio VARCHAR(30);
  v_mov public.cuenta_corriente_movimientos;
BEGIN
  v_club_id := public.current_club_id();
  v_usuario_id := auth.uid();
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  SELECT * INTO v_jugador
  FROM public.jugadores
  WHERE id = p_jugador_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El jugador no existe o no pertenece a tu club.';
  END IF;
  IF NOT v_jugador.activo THEN
    RAISE EXCEPTION 'El jugador está inactivo.';
  END IF;

  SELECT
    COALESCE(SUM(monto) FILTER (WHERE tipo = 'cargo'), 0)
    - COALESCE(SUM(monto) FILTER (WHERE tipo = 'pago'), 0)
    INTO v_saldo
  FROM public.cuenta_corriente_movimientos
  WHERE club_id = v_club_id
    AND jugador_id = p_jugador_id
    AND activo = TRUE;

  IF v_saldo <= 0 THEN
    RAISE EXCEPTION 'Este jugador no tiene deuda en cuenta corriente.';
  END IF;

  IF p_monto IS NULL THEN
    v_monto := v_saldo;
  ELSE
    IF p_monto <= 0 THEN
      RAISE EXCEPTION 'El monto a cobrar debe ser mayor a 0.';
    END IF;
    IF p_monto > v_saldo + 0.005 THEN
      RAISE EXCEPTION
        'El monto (%) supera la deuda de cuenta corriente (%).',
        TO_CHAR(p_monto, 'FM999G999G999D99'),
        TO_CHAR(v_saldo, 'FM999G999G999D99');
    END IF;
    v_monto := p_monto;
  END IF;

  -- Cuenta destino: EXPLÍCITA y del club (nunca la default del medio —
  -- el cobro de CC siempre impacta la cuenta que el usuario eligió).
  IF p_cuenta_id IS NULL THEN
    RAISE EXCEPTION 'Elegí la cuenta del club donde entra el pago.';
  END IF;
  SELECT es_caja_fisica INTO v_es_caja
  FROM public.cuentas
  WHERE id = p_cuenta_id AND club_id = v_club_id AND activa = TRUE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cuenta indicada no existe, está inactiva o no pertenece a tu club.';
  END IF;
  v_cuenta_id := p_cuenta_id;
  -- El medio se deriva del tipo de cuenta (informativo en el ledger).
  SELECT CASE c.tipo
    WHEN 'efectivo' THEN 'efectivo'
    WHEN 'banco' THEN 'transferencia'
    WHEN 'billetera' THEN 'mp'
    ELSE 'otro'
  END INTO v_medio
  FROM public.cuentas c WHERE c.id = v_cuenta_id;
  p_medio_pago := v_medio;

  IF COALESCE(v_es_caja, FALSE) THEN
    v_turno_caja_id := public.current_club_caja_abierta();
    IF v_turno_caja_id IS NULL THEN
      RAISE EXCEPTION 'No hay una caja abierta para recibir efectivo.';
    END IF;
  END IF;

  IF p_medio_pago IS NULL OR p_medio_pago NOT IN
    ('efectivo','transferencia','mp','mercadopago','mercado_pago','tarjeta','otro') THEN
    RAISE EXCEPTION 'El medio de pago del cobro no es válido.';
  END IF;

  INSERT INTO public.cuenta_corriente_movimientos (
    club_id, jugador_id, tipo, monto, concepto,
    medio_pago, cuenta_id, turno_caja_id, usuario_id, observaciones
  ) VALUES (
    v_club_id, p_jugador_id, 'pago', v_monto, 'Pago cuenta corriente',
    p_medio_pago, v_cuenta_id, v_turno_caja_id, v_usuario_id,
    NULLIF(BTRIM(COALESCE(p_observaciones, '')), '')
  ) RETURNING * INTO v_mov;

  RETURN v_mov;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cobrar_cuenta_corriente(BIGINT, DECIMAL, BIGINT, VARCHAR, TEXT)
  TO authenticated;

-- La RPC vieja `fn_pagar_cuenta_corriente` quedó huérfana (creada a mano,
-- sin tabla de CC detrás y sin callers en el frontend). Se elimina para
-- que no queden dos implementaciones compitiendo.
DROP FUNCTION IF EXISTS public.fn_pagar_cuenta_corriente(BIGINT, DECIMAL, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS public.fn_pagar_cuenta_corriente(BIGINT, DECIMAL, VARCHAR, TEXT, BIGINT);

-- ============================================================================
-- 5. fn_anular_movimiento_cc — anula un cargo o un pago del ledger
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_anular_movimiento_cc(
  p_movimiento_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_rol TEXT := public.current_user_rol();
  v_mov public.cuenta_corriente_movimientos;
  v_caja_cerrada BOOLEAN := FALSE;
  v_entro_al_cajon BOOLEAN := FALSE;
  v_caja_abierta BIGINT;
BEGIN
  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para anular movimientos de cuenta corriente.';
  END IF;

  SELECT * INTO v_mov
  FROM public.cuenta_corriente_movimientos
  WHERE id = p_movimiento_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El movimiento no existe o no pertenece a tu club.';
  END IF;
  IF NOT v_mov.activo THEN
    RAISE EXCEPTION 'Este movimiento ya está anulado.';
  END IF;

  -- ── Cargo: la deuda vuelve al turno. Se borra el reserva_pago asociado
  -- (fn_eliminar_pago_reserva recalcula estado/cuotas del turno) y el
  -- trigger AFTER DELETE marca el movimiento como inactivo.
  IF v_mov.tipo = 'cargo' THEN
    IF v_mov.reserva_pago_id IS NOT NULL THEN
      PERFORM public.fn_eliminar_pago_reserva(
        v_mov.reserva_pago_id,
        'Anulación de cargo a cuenta corriente'
          || COALESCE(' · ' || NULLIF(BTRIM(COALESCE(p_motivo, '')), ''), '')
      );
    END IF;
    UPDATE public.cuenta_corriente_movimientos
    SET activo = FALSE,
        anulado_motivo = COALESCE(NULLIF(BTRIM(COALESCE(p_motivo, '')), ''), 'Anulación'),
        anulado_por = auth.uid(),
        anulado_en = NOW()
    WHERE id = v_mov.id AND activo = TRUE;
    RETURN jsonb_build_object('ok', TRUE, 'tipo', 'cargo', 'id', v_mov.id);
  END IF;

  -- ── Pago: la plata salió de una cuenta. Si fue a una caja ya cerrada,
  -- mismas reglas que fn_anular_cobro (admin + motivo + ajuste en caja
  -- abierta si entró al cajón físico).
  IF v_mov.turno_caja_id IS NOT NULL THEN
    SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
    FROM public.turnos_caja WHERE id = v_mov.turno_caja_id;
    v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.cuentas c
    WHERE c.id = v_mov.cuenta_id AND c.club_id = v_club_id
      AND c.es_caja_fisica = TRUE
  ) INTO v_entro_al_cajon;
  IF NOT v_entro_al_cajon AND v_mov.cuenta_id IS NULL
     AND v_mov.medio_pago = 'efectivo' THEN
    v_entro_al_cajon := TRUE;
  END IF;

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede anularlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(COALESCE(p_motivo, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la anulación.';
    END IF;
    IF v_entro_al_cajon THEN
      v_caja_abierta := public.current_club_caja_abierta();
      IF v_caja_abierta IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta para registrar la anulación del cobro.';
      END IF;
      INSERT INTO public.caja_movimientos_manuales (
        club_id, turno_caja_id, tipo, monto, concepto, observaciones,
        usuario_id, impacta_cuenta
      ) VALUES (
        v_club_id, v_caja_abierta, 'ajuste_negativo', v_mov.monto,
        'Anulación de pago de cuenta corriente (' || v_mov.jugador_id || ')',
        BTRIM(p_motivo), auth.uid(), FALSE
      );
    END IF;
  END IF;

  UPDATE public.cuenta_corriente_movimientos
  SET activo = FALSE,
      anulado_motivo = COALESCE(NULLIF(BTRIM(COALESCE(p_motivo, '')), ''), 'Anulación'),
      anulado_por = auth.uid(),
      anulado_en = NOW()
  WHERE id = v_mov.id AND activo = TRUE;

  RETURN jsonb_build_object('ok', TRUE, 'tipo', 'pago', 'id', v_mov.id, 'monto', v_mov.monto);
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_anular_movimiento_cc(BIGINT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_anular_movimiento_cc(BIGINT, TEXT) FROM PUBLIC;

COMMENT ON FUNCTION public.fn_anular_movimiento_cc(BIGINT, TEXT) IS
  'Anula un movimiento de cuenta corriente: cargo → reabre la deuda del '
  'turno (borra el reserva_pago asociado); pago → mismas reglas de caja '
  'cerrada que fn_anular_cobro. 0210.';

-- ============================================================================
-- 6. Trigger: si se borra un reserva_pago 'cuenta_corriente' por cualquier
--    camino (fn_eliminar_pago_reserva, anulación admin, etc.), el cargo CC
--    se anula automáticamente — la deuda no puede quedar en los dos lados.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cc_anular_cargo_al_borrar_pago()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.medio_pago = 'cuenta_corriente' THEN
    UPDATE public.cuenta_corriente_movimientos
    SET activo = FALSE,
        anulado_motivo = COALESCE(anulado_motivo, 'Pago del turno anulado'),
        anulado_en = COALESCE(anulado_en, NOW())
    WHERE reserva_pago_id = OLD.id
      AND tipo = 'cargo'
      AND activo = TRUE;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_cc_anular_cargo ON public.reserva_pagos;
CREATE TRIGGER trg_cc_anular_cargo
AFTER DELETE ON public.reserva_pagos
FOR EACH ROW
EXECUTE FUNCTION public.fn_cc_anular_cargo_al_borrar_pago();

-- ============================================================================
-- 7. v_movimientos_cuenta — + rama pagos de cuenta corriente
--    (cuerpo de 0191 + rama nueva)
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
  SELECT r.cuenta_id, r.club_id, r.fecha::timestamptz, 'retiro', r.id,
         (-1)::smallint, r.monto
  FROM public.retiros r
  WHERE r.cuenta_id IS NOT NULL AND r.activo = TRUE
  UNION ALL
  -- 0191: sin fallback a medio_cuenta_default — solo cuenta_id explícita.
  SELECT cm.cuenta_id, cm.club_id, cm.fecha_hora,
         'caja_manual', cm.id,
         (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint, cm.monto
  FROM public.caja_movimientos_manuales cm
  WHERE cm.impacta_cuenta = TRUE
    AND cm.cuenta_id IS NOT NULL
  UNION ALL
  SELECT tr.cuenta_origen_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_origen', tr.id, (-1)::smallint, tr.monto
  FROM public.transferencias tr
  UNION ALL
  SELECT tr.cuenta_destino_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_destino', tr.id, 1::smallint, tr.monto
  FROM public.transferencias tr
  UNION ALL
  -- 0210: cobros de cuenta corriente de jugadores (sólo pagos con cuenta).
  SELECT m.cuenta_id, m.club_id, m.fecha_hora,
         'cuenta_corriente', m.id, 1::smallint, m.monto
  FROM public.cuenta_corriente_movimientos m
  WHERE m.tipo = 'pago'
    AND m.cuenta_id IS NOT NULL
    AND m.activo = TRUE;

COMMENT ON VIEW public.v_movimientos_cuenta IS
  'Libro mayor de cuentas: UNION de todos los movimientos con cuenta_id. '
  '0210: + rama cuenta_corriente (pagos de deuda de jugadores).';

-- ============================================================================
-- 8. v_movimientos_cuenta_detalle_sin_reversion — + rama CC
--    (cuerpo de 0196 + rama nueva)
-- ============================================================================
CREATE OR REPLACE VIEW public.v_movimientos_cuenta_detalle_sin_reversion
WITH (security_invoker = true) AS

  -- 1. Cobros de reservas (con referencia al turno: fecha, horario, cancha)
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
    CASE
      WHEN r.id IS NOT NULL THEN
        ('Turno ' || TO_CHAR(r.fecha, 'DD/MM')
         || ' ' || TO_CHAR(r.hora_inicio, 'HH24:MI')
         || '–' || TO_CHAR(r.hora_fin, 'HH24:MI')
         || COALESCE(' · ' || ch.nombre, '')
         || COALESCE(' — ' || NULLIF(TRIM(COALESCE(rp.observaciones, '')), ''), ''))::text
      ELSE COALESCE(rp.observaciones, 'Pago de turno')::text
    END AS detalle,
    (CASE WHEN rp.tipo = 'reembolso' THEN -1 ELSE 1 END)::smallint AS signo,
    rp.monto::numeric(12,2) AS monto,
    rp.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    rp.turno_caja_id
  FROM reserva_pagos rp
  JOIN cuentas c ON c.id = rp.cuenta_id
  LEFT JOIN reservas r ON r.id = rp.reserva_id
  LEFT JOIN canchas ch ON ch.id = r.cancha_id
  LEFT JOIN usuarios u ON u.id = rp.usuario_id
  WHERE rp.cuenta_id IS NOT NULL

  UNION ALL

  -- 2. Cobros de clases (con referencia: profesor, fecha ocurrencia, horario, cancha)
  SELECT
    ('clase_cobro_' || cc.id)::text AS id,
    cc.club_id,
    cc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    cc.fecha_hora AS fecha_hora,
    'clase_cobro'::text AS origen,
    'Cobro Clase'::text AS concepto,
    CASE
      WHEN cl.id IS NOT NULL THEN
        ('Clase ' || COALESCE(pr.nombre || ' · ', '')
         || TO_CHAR(cc.fecha, 'DD/MM')
         || ' ' || TO_CHAR(cl.hora_inicio, 'HH24:MI')
         || '–' || TO_CHAR(cl.hora_inicio + (cl.duracion_min || ' minutes')::interval, 'HH24:MI')
         || COALESCE(' · ' || ch.nombre, '')
         || COALESCE(' — ' || NULLIF(TRIM(COALESCE(cc.observaciones, '')), ''), ''))::text
      ELSE COALESCE(cc.observaciones, 'Cobro de clase')::text
    END AS detalle,
    1::smallint AS signo,
    cc.monto::numeric(12,2) AS monto,
    cc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    cc.turno_caja_id
  FROM clase_cobros cc
  JOIN cuentas c ON c.id = cc.cuenta_id
  LEFT JOIN clases cl ON cl.id = cc.clase_id
  LEFT JOIN profesores pr ON pr.id = cl.profesor_id
  LEFT JOIN canchas ch ON ch.id = cl.cancha_id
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

  -- 7. Movimientos manuales de caja — 0191: solo cuenta_id explícita
  --    (sin fallback a medio_cuenta_default).
  SELECT
    ('caja_manual_' || cm.id)::text AS id,
    cm.club_id,
    cm.cuenta_id,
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
  JOIN cuentas c ON c.id = cm.cuenta_id
  LEFT JOIN usuarios u ON u.id = cm.usuario_id
  WHERE cm.impacta_cuenta = TRUE
    AND cm.cuenta_id IS NOT NULL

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
    AND r.activo = TRUE

  UNION ALL

  -- 9. 0210: cobros de cuenta corriente de jugadores
  SELECT
    ('cuenta_corriente_' || m.id)::text AS id,
    m.club_id,
    m.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    m.fecha_hora,
    'cuenta_corriente'::text AS origen,
    'Cobro Cta. Cte.'::text AS concepto,
    (COALESCE(j.nombre, 'Jugador')
     || COALESCE(' — ' || NULLIF(TRIM(COALESCE(m.observaciones, '')), ''), ''))::text AS detalle,
    1::smallint AS signo,
    m.monto::numeric(12,2) AS monto,
    m.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    m.turno_caja_id
  FROM public.cuenta_corriente_movimientos m
  JOIN public.cuentas c ON c.id = m.cuenta_id
  LEFT JOIN public.jugadores j ON j.id = m.jugador_id
  LEFT JOIN public.usuarios u ON u.id = m.usuario_id
  WHERE m.tipo = 'pago'
    AND m.cuenta_id IS NOT NULL
    AND m.activo = TRUE;

COMMENT ON VIEW public.v_movimientos_cuenta_detalle_sin_reversion IS
  'Detalle del libro mayor sin reversiones de venta. 0210: + rama
   cuenta_corriente (pagos de deuda de jugadores, con nombre del jugador).';

-- ============================================================================
-- 9. fn_cerrar_caja — + rama cuenta corriente en entradas al cajón
--    (idéntica a 0205 salvo la rama nueva en v_entradas_cobros)
-- ============================================================================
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
  v_cuenta_retiro BIGINT;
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
  -- 0210: + pagos de cuenta corriente de jugadores.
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
    UNION ALL
    SELECT m.monto, 'pago' AS tipo
      FROM public.cuenta_corriente_movimientos m
      WHERE m.turno_caja_id = p_turno_caja_id
        AND m.tipo = 'pago'
        AND m.activo = TRUE
        AND m.cuenta_id IN (SELECT id FROM public.cuentas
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
  --   'retiro'   → sale del club: INSERT en retiros. 0205: la cuenta de
  --                origen es elegible vía p_contado_cuenta_id (cualquier
  --                cuenta activa del club); default = caja física.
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
      -- 'retiro': sale del club → tabla retiros. 0205: cuenta origen
      -- elegible (default caja física) → resta saldo de la cuenta elegida
      -- en el libro mayor y el resultado final del EERR.
      v_cuenta_retiro := v_cuenta_caja;
      IF p_contado_cuenta_id IS NOT NULL THEN
        SELECT c.id INTO v_cuenta_retiro
        FROM public.cuentas c
        WHERE c.id = p_contado_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_retiro IS NULL THEN
          RAISE EXCEPTION
            'La cuenta de origen del retiro no existe, no está activa o no pertenece a tu club.';
        END IF;
      END IF;

      INSERT INTO public.retiros (
        club_id, fecha, monto, motivo, observaciones, cuenta_id, usuario_id
      ) VALUES (
        v_club_id, CURRENT_DATE, v_salida_contado,
        'Retiro de efectivo al cierre de caja', p_observaciones,
        v_cuenta_retiro, auth.uid()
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
      salida_efectivo_cuenta_id = CASE
        WHEN v_contado_accion = 'deposito' THEN v_cuenta_destino
        WHEN v_contado_accion = 'retiro' THEN v_cuenta_retiro
        ELSE NULL END
  WHERE id = p_turno_caja_id
  RETURNING * INTO v_turno;

  RETURN v_turno;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT, VARCHAR, DECIMAL, BIGINT)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
