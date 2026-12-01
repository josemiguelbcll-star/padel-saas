-- ============================================================================
-- 0181_cuentas_libres_sin_defaults.sql
--
-- OBJETIVO: los clubes definen SUS cuentas libremente (ya existe el ABM en
-- Configuración → Tesorería) y puedan quitar defaults/medios/cuentas sin que
-- se rompan los números. Hoy hay dos puntos de quiebre:
--
--   (A) caja_movimientos_manuales NO tiene cuenta_id: las vistas del libro
--       la imputan vía medio_cuenta_default['efectivo']. Si el club borra ese
--       default (la UI ya lo permite), TODOS los movimientos manuales de caja
--       desaparecen del libro de cuentas en silencio.
--
--   (B) Los cobros resuelven cuenta_id dentro de cada RPC (medio_cuenta_
--       default). Si el club borra el default de un medio, el cobro queda con
--       cuenta_id NULL → invisible en libro/transferencias, y si es efectivo
--       el ARQUEO tampoco lo cuenta (fn_cerrar_caja exige cuenta es_caja_
--       fisica) → cajón descuadrado.
--
-- SOLUCIÓN (triggers — no se reescriben las ~15 RPCs de cobro):
--
--   1. caja_movimientos_manuales.cuenta_id + backfill + trigger BEFORE
--      INSERT que la resuelve (default efectivo → si no, la cuenta
--      es_caja_fisica activa). Cubre las 6 RPCs que insertan movimientos
--      manuales sin tocarlas.
--
--   2. Trigger BEFORE INSERT en las 6 tablas de movimiento de plata
--      (reserva_pagos, clase_cobros, venta_pagos, gasto_cuotas,
--      otros_ingresos, gastos): si cuenta_id queda NULL, resuelve por
--      medio_cuenta_default[medio_pago]; y si el medio es 'efectivo' y sigue
--      NULL, asigna la cuenta es_caja_fisica activa del club. Así un cobro
--      en efectivo NUNCA queda sin cuenta mientras el club tenga una caja
--      física → el arqueo siempre lo cuenta.
--      (En gasto_cuotas/otros_ingresos/gastos el trigger solo actúa cuando
--      medio_pago IS NOT NULL, que por CHECK = pago ya registrado; las
--      cuotas pendientes tienen medio NULL → no se tocan.)
--
--   3. Vistas v_movimientos_cuenta / _detalle_sin_reversion: la rama
--      caja_manual usa COALESCE(cm.cuenta_id, mcd.cuenta_id) → filas
--      históricas sin cuenta_id siguen imputando por el camino viejo.
--
--   4. Guard en cuentas (BEFORE UPDATE):
--      - No se puede desactivar ni quitar es_caja_fisica de la ÚLTIMA
--        cuenta de caja física activa del club (el arqueo necesita una).
--      - Al desactivar una cuenta se borran sus medio_cuenta_default
--        (el medio queda sin default → el operador elige cuenta al cobrar,
--        comportamiento ya diseñado en 0056).
--
--   5. Guard en medio_cuenta_default (BEFORE INSERT/UPDATE):
--      - medio 'efectivo' SOLO puede apuntar a cuenta es_caja_fisica.
--      - medio distinto de 'efectivo' NO puede apuntar a es_caja_fisica
--        (una transferencia no puede caer en el cajón: rompería el arqueo).
--      - la cuenta debe existir en el club y estar activa.
--
-- NO se backfillean cobros históricos con cuenta NULL (cambiaría saldos y
-- arqueos ya cerrados). Solo movimientos manuales de caja, donde la
-- imputación vieja (mcd['efectivo']) era la misma que la nueva — el
-- resultado del libro no cambia, solo se vuelve independiente del default.
--
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. caja_movimientos_manuales.cuenta_id
-- ----------------------------------------------------------------------------
ALTER TABLE public.caja_movimientos_manuales
  ADD COLUMN IF NOT EXISTS cuenta_id BIGINT REFERENCES public.cuentas(id);

CREATE INDEX IF NOT EXISTS idx_caja_mov_man_cuenta
  ON public.caja_movimientos_manuales (cuenta_id)
  WHERE cuenta_id IS NOT NULL;

COMMENT ON COLUMN public.caja_movimientos_manuales.cuenta_id IS
  'Cuenta del libro mayor a la que impacta el movimiento. 0181: antes se
   deducía vía medio_cuenta_default[efectivo] en las vistas — si el club
   borraba ese default, el movimiento desaparecía del libro. Ahora se
   captura al insertar (trigger fn_caja_mov_set_cuenta). NULL solo en filas
   históricas que ninguna regla pudo resolver (las vistas caen al join
   viejo como fallback).';

-- Backfill: misma regla que usaban las vistas (default efectivo del club).
UPDATE public.caja_movimientos_manuales cm
SET cuenta_id = mcd.cuenta_id
FROM public.medio_cuenta_default mcd
WHERE cm.cuenta_id IS NULL
  AND mcd.club_id = cm.club_id
  AND mcd.medio_pago = 'efectivo';

-- Filas que quedaron sin default (club que ya borró el mcd['efectivo']):
-- se asignan a la primera cuenta de caja física activa del club — es la
-- misma cuenta a la que las vistas NO las estaban imputando (quedaban
-- invisibles); esto las hace visibles de nuevo en el libro.
UPDATE public.caja_movimientos_manuales cm
SET cuenta_id = sub.cuenta_id
FROM (
  SELECT DISTINCT ON (club_id) club_id, id AS cuenta_id
  FROM public.cuentas
  WHERE es_caja_fisica = TRUE AND activa = TRUE
  ORDER BY club_id, orden, id
) sub
WHERE cm.cuenta_id IS NULL
  AND sub.club_id = cm.club_id;

-- ----------------------------------------------------------------------------
-- 2. Trigger: resolver cuenta_id en movimientos manuales de caja.
--    BEFORE INSERT — la tabla es inmutable (no hay UPDATE/DELETE).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_caja_mov_set_cuenta()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.cuenta_id IS NULL THEN
    -- 1) default del medio 'efectivo' del club (comportamiento histórico)
    SELECT mcd.cuenta_id INTO NEW.cuenta_id
    FROM public.medio_cuenta_default mcd
    WHERE mcd.club_id = NEW.club_id
      AND mcd.medio_pago = 'efectivo';
  END IF;

  IF NEW.cuenta_id IS NULL THEN
    -- 2) sin default: la cuenta de caja física activa (la del cajón).
    --    ORDER BY orden,id = determinístico si el club tiene varias.
    SELECT c.id INTO NEW.cuenta_id
    FROM public.cuentas c
    WHERE c.club_id = NEW.club_id
      AND c.es_caja_fisica = TRUE
      AND c.activa = TRUE
    ORDER BY c.orden, c.id
    LIMIT 1;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_caja_mov_set_cuenta ON public.caja_movimientos_manuales;
CREATE TRIGGER trg_caja_mov_set_cuenta
  BEFORE INSERT ON public.caja_movimientos_manuales
  FOR EACH ROW EXECUTE FUNCTION public.fn_caja_mov_set_cuenta();

-- ----------------------------------------------------------------------------
-- 3. Trigger genérico: resolver cuenta_id en las tablas de movimiento
--    de plata. Todas tienen (club_id, cuenta_id, medio_pago) con esos
--    nombres → una sola función para las 6.
--
--    BEFORE INSERT solamente — un UPDATE que nulea cuenta_id es una
--    anulación deliberada (ej. fn_anular_pago_cuota) y NO debe
--    re-resolverse.
--    Reglas (solo actúa si cuenta_id IS NULL):
--      a) default del medio en medio_cuenta_default.
--      b) si el medio es 'efectivo' y sigue NULL → cuenta es_caja_fisica
--         activa del club. Un cobro/pago en efectivo NUNCA queda sin
--         cuenta mientras exista una caja física → el arqueo siempre lo
--         cuenta (fn_cerrar_caja exige cuenta es_caja_fisica).
--
--    En las tablas con "pago atómico" (gastos, otros_ingresos,
--    gasto_cuotas) medio_pago NOT NULL ⟺ pago registrado → la condición
--    es segura: cuotas pendientes (medio NULL) no se tocan.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_resolver_cuenta_por_medio()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.cuenta_id IS NULL AND NEW.medio_pago IS NOT NULL THEN
    SELECT mcd.cuenta_id INTO NEW.cuenta_id
    FROM public.medio_cuenta_default mcd
    WHERE mcd.club_id = NEW.club_id
      AND mcd.medio_pago = NEW.medio_pago;
  END IF;

  IF NEW.cuenta_id IS NULL AND NEW.medio_pago = 'efectivo' THEN
    SELECT c.id INTO NEW.cuenta_id
    FROM public.cuentas c
    WHERE c.club_id = NEW.club_id
      AND c.es_caja_fisica = TRUE
      AND c.activa = TRUE
    ORDER BY c.orden, c.id
    LIMIT 1;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.reserva_pagos;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.reserva_pagos
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.clase_cobros;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.clase_cobros
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.venta_pagos;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.venta_pagos
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.gasto_cuotas;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.gasto_cuotas
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.otros_ingresos;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.otros_ingresos
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.gastos;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.gastos
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

-- ----------------------------------------------------------------------------
-- 4. Guard en cuentas: no quedar sin caja física + limpiar defaults al
--    desactivar.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cuentas_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- No permitir dejar al club sin NINGUNA cuenta de caja física activa.
  IF OLD.es_caja_fisica = TRUE AND OLD.activa = TRUE
     AND (NEW.es_caja_fisica = FALSE OR NEW.activa = FALSE) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.cuentas c2
      WHERE c2.club_id = OLD.club_id
        AND c2.id <> OLD.id
        AND c2.es_caja_fisica = TRUE
        AND c2.activa = TRUE
    ) THEN
      RAISE EXCEPTION
        'No podés desactivar ni quitar de caja física la única cuenta de efectivo del club. Primero creá o activá otra cuenta de caja física.';
    END IF;
  END IF;

  -- Al desactivar una cuenta, sus defaults de medio quedan huérfanos:
  -- se limpian (el medio pasa a "sin default" → el operador elige cuenta
  -- al cobrar, comportamiento ya soportado por todas las RPCs).
  IF OLD.activa = TRUE AND NEW.activa = FALSE THEN
    DELETE FROM public.medio_cuenta_default
    WHERE club_id = OLD.club_id AND cuenta_id = OLD.id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_cuentas_guard ON public.cuentas;
CREATE TRIGGER trg_cuentas_guard
  BEFORE UPDATE ON public.cuentas
  FOR EACH ROW EXECUTE FUNCTION public.fn_cuentas_guard();

-- ----------------------------------------------------------------------------
-- 5. Guard en medio_cuenta_default: coherencia medio ↔ tipo de cuenta.
--    Protege el arqueo: efectivo vive en el cajón; lo bancario no.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_medio_cuenta_default_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caja_fisica BOOLEAN;
  v_activa BOOLEAN;
BEGIN
  SELECT c.es_caja_fisica, c.activa
    INTO v_caja_fisica, v_activa
  FROM public.cuentas c
  WHERE c.id = NEW.cuenta_id AND c.club_id = NEW.club_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cuenta indicada no existe o no pertenece a tu club.';
  END IF;
  IF v_activa = FALSE THEN
    RAISE EXCEPTION 'No podés asignar una cuenta inactiva como cuenta por defecto.';
  END IF;
  IF NEW.medio_pago = 'efectivo' AND v_caja_fisica = FALSE THEN
    RAISE EXCEPTION
      'El medio Efectivo solo puede tener como cuenta por defecto una cuenta de caja física (sino el cobro no entraría al arqueo).';
  END IF;
  IF NEW.medio_pago <> 'efectivo' AND v_caja_fisica = TRUE THEN
    RAISE EXCEPTION
      'Un medio que no es efectivo no puede apuntar a una cuenta de caja física: entraría al arqueo del cajón como si fuera efectivo.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_medio_cuenta_default_guard ON public.medio_cuenta_default;
CREATE TRIGGER trg_medio_cuenta_default_guard
  BEFORE INSERT OR UPDATE ON public.medio_cuenta_default
  FOR EACH ROW EXECUTE FUNCTION public.fn_medio_cuenta_default_guard();

-- ----------------------------------------------------------------------------
-- 6. Vistas: rama caja_manual con COALESCE(cm.cuenta_id, mcd.cuenta_id).
--    Mismo contrato de columnas → CREATE OR REPLACE válido.
-- ----------------------------------------------------------------------------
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
  -- 0181: cuenta propia si existe; fallback al default viejo para filas
  -- históricas que quedaron con cuenta_id NULL.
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
  'Libro mayor derivado de tesorería. 0179: anulados fuera del libro.
   0181: caja_manual se imputa por cm.cuenta_id (propio) con fallback al
   medio_cuenta_default[efectivo] para filas históricas — quitar el
   default del club ya no esconde movimientos del libro.';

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

  -- 7. Movimientos manuales de caja — 0181: cuenta propia con fallback
  --    al default viejo para filas históricas sin cuenta_id.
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
    AND COALESCE(cm.cuenta_id, mcd.cuenta_id) IS NOT NULL;

COMMENT ON VIEW public.v_movimientos_cuenta_detalle_sin_reversion IS
  'Detalle del libro mayor sin reversiones de venta (0181: rama
   caja_manual imputa por cuenta_id propio con fallback al default).';

COMMIT;

-- ============================================================================
-- FIN 0181_cuentas_libres_sin_defaults.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIONES POST-MIGRACIÓN — CORRER MANUALMENTE
-- ============================================================================
-- (a) Todo movimiento manual de caja tiene cuenta resuelta:
--   SELECT COUNT(*) FROM caja_movimientos_manuales
--   WHERE cuenta_id IS NULL AND impacta_cuenta = TRUE;
--   (esperado: 0, salvo clubes sin ninguna cuenta es_caja_fisica)
--
-- (b) El libro no cambia para clubes que conservan su default 'efectivo':
--   comparar v_cuentas_saldo antes/después (debe ser idéntico).
--
-- (c) Simular club sin default 'efectivo': borrar la fila de
--   medio_cuenta_default y cobrar un turno en efectivo → el pago debe
--   quedar con cuenta_id = la cuenta de caja física (trigger) y el arqueo
--   debe contarla.
--
-- (d) Intentar desactivar la única cuenta es_caja_fisica → debe fallar con
--   el mensaje del guard.
--
-- (e) Intentar mapear 'transferencia' → cuenta es_caja_fisica en
--   medio_cuenta_default → debe fallar con el mensaje del guard.
