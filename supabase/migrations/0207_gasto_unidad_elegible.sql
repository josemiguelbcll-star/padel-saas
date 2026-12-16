-- ============================================================================
-- 0207 — Unidad de negocio elegible al registrar un gasto
-- ----------------------------------------------------------------------------
-- Hasta acá el gasto heredaba la unidad de su categoría y no había forma de
-- cargar un gasto "a otra unidad" sin crear una categoría nueva. Se agrega
-- p_unidad_id (opcional): cuando viene, pisa el snapshot unidad_id/nombre/
-- tipo; cuando es NULL, comportamiento idéntico al actual (unidad de la
-- categoría). Los callers internos usan notación nombrada → compatibles.
-- ============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.fn_registrar_gasto(
  BIGINT, DECIMAL, DATE, VARCHAR, TEXT, DATE, VARCHAR, BIGINT, DATE, BOOLEAN, BIGINT, BIGINT
);

CREATE OR REPLACE FUNCTION public.fn_registrar_gasto(
  p_categoria_id BIGINT,
  p_monto DECIMAL,
  p_fecha_gasto DATE,
  p_proveedor VARCHAR DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_fecha_pago DATE DEFAULT NULL,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_proveedor_id BIGINT DEFAULT NULL,
  p_fecha_vencimiento DATE DEFAULT NULL,
  p_skip_cuota_automatica BOOLEAN DEFAULT FALSE,
  p_gasto_recurrente_id BIGINT DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_unidad_id BIGINT DEFAULT NULL                            -- ⭐ NUEVO 0207
)
RETURNS gastos
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_categoria categorias_gasto;
  v_unidad unidades_negocio;
  v_proveedor proveedores;
  v_proveedor_snapshot VARCHAR(120) := p_proveedor;
  v_recurrente gastos_recurrentes;
  v_turno_caja_id BIGINT := NULL;
  v_gasto gastos;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF current_user_rol() NOT IN ('admin','vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para registrar gastos.';
  END IF;

  -- Validaciones de input.
  IF p_monto IS NULL OR p_monto <= 0 THEN
    RAISE EXCEPTION 'El monto del gasto debe ser mayor a 0.';
  END IF;

  IF p_fecha_gasto IS NULL THEN
    RAISE EXCEPTION 'La fecha del gasto es obligatoria.';
  END IF;

  -- Pago atómico: o ambos vienen, o ninguno.
  IF (p_fecha_pago IS NOT NULL) <> (p_medio_pago IS NOT NULL) THEN
    RAISE EXCEPTION
      'Si pagás el gasto, tenés que indicar fecha de pago Y medio de pago. Si no, dejá ambos vacíos (queda pendiente).';
  END IF;

  -- Validar medio_pago si viene.
  IF p_medio_pago IS NOT NULL
     AND p_medio_pago NOT IN ('efectivo','transferencia','mp','tarjeta','otro') THEN
    RAISE EXCEPTION 'Medio de pago inválido.';
  END IF;

  -- Resolver categoría → unidad (con check de club).
  SELECT * INTO v_categoria
  FROM categorias_gasto
  WHERE id = p_categoria_id AND club_id = v_club_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La categoría no existe o no pertenece a tu club.';
  END IF;

  IF NOT v_categoria.activa THEN
    RAISE EXCEPTION
      'La categoría "%" está desactivada — no se pueden cargar gastos sobre ella. Pedile al admin que la reactive o elegí otra.',
      v_categoria.nombre;
  END IF;

  -- ⭐ 0207 — Unidad del gasto: override opcional o la de la categoría.
  IF p_unidad_id IS NOT NULL THEN
    SELECT * INTO v_unidad
    FROM unidades_negocio
    WHERE id = p_unidad_id AND club_id = v_club_id AND activa = TRUE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La unidad de negocio elegida no existe, no está activa o no pertenece a tu club.';
    END IF;
  ELSE
    SELECT * INTO v_unidad
    FROM unidades_negocio
    WHERE id = v_categoria.unidad_id AND club_id = v_club_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'La unidad de negocio asociada a la categoría no existe.';
    END IF;
  END IF;

  -- Resolver proveedor si viene proveedor_id (snapshot del nombre gana).
  IF p_proveedor_id IS NOT NULL THEN
    SELECT * INTO v_proveedor
    FROM proveedores
    WHERE id = p_proveedor_id AND club_id = v_club_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El proveedor no existe o no pertenece a tu club.';
    END IF;
    IF NOT v_proveedor.activo THEN
      RAISE EXCEPTION
        'El proveedor "%" está desactivado. Reactivalo desde Configuración → Proveedores antes de cargar el gasto.',
        v_proveedor.nombre;
    END IF;

    v_proveedor_snapshot := v_proveedor.nombre;
  END IF;

  -- 0046/0049: plantilla recurrente — valida + uno-por-mes.
  IF p_gasto_recurrente_id IS NOT NULL THEN
    SELECT * INTO v_recurrente
    FROM gastos_recurrentes
    WHERE id = p_gasto_recurrente_id AND club_id = v_club_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'La plantilla recurrente no existe o no pertenece a tu club.';
    END IF;

    IF v_recurrente.categoria_id <> p_categoria_id THEN
      RAISE EXCEPTION
        'La categoría del gasto no coincide con la categoría de la plantilla "%". Si querés cambiar la categoría, editá la plantilla primero.',
        v_recurrente.concepto;
    END IF;

    IF EXISTS (
      SELECT 1 FROM gastos
      WHERE gasto_recurrente_id = p_gasto_recurrente_id
        AND club_id = v_club_id
        AND activo = TRUE
        AND date_trunc('month', fecha_gasto::timestamp)
            = date_trunc('month', p_fecha_gasto::timestamp)
    ) THEN
      RAISE EXCEPTION
        'Ya cargaste un gasto de "%" para %. Si el monto está mal, corregilo desde la tarjeta de recurrentes (no cargues otro).',
        v_recurrente.concepto, to_char(p_fecha_gasto, 'MM/YYYY');
    END IF;
  END IF;

  -- 0058 — Resolver cuenta (solo si el gasto se paga DIRECTO) + regla
  -- de oro generalizada. Un gasto pendiente (sin medio) deja cuenta_id NULL: el
  -- pago vive en gasto_cuotas (su cuenta la setea fn_pagar_cuota).
  IF p_medio_pago IS NOT NULL THEN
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

    IF v_es_caja THEN
      v_turno_caja_id := current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar/pagar en efectivo.';
      END IF;
    END IF;
  END IF;

  -- INSERT del gasto (puede disparar uq_gasto_recurrente_mes en una race).
  BEGIN
    INSERT INTO gastos (
      club_id,
      categoria_id, categoria_nombre,
      unidad_id, unidad_nombre, unidad_tipo,
      monto, fecha_gasto,
      fecha_pago, medio_pago, turno_caja_id,
      proveedor, proveedor_id,
      observaciones,
      gasto_recurrente_id,
      usuario_id,
      cuenta_id
    ) VALUES (
      v_club_id,
      v_categoria.id, v_categoria.nombre,
      v_unidad.id, v_unidad.nombre, v_unidad.tipo,
      p_monto, p_fecha_gasto,
      p_fecha_pago, p_medio_pago, v_turno_caja_id,
      v_proveedor_snapshot, p_proveedor_id,
      p_observaciones,
      p_gasto_recurrente_id,
      v_usuario_id,
      v_cuenta_id
    )
    RETURNING * INTO v_gasto;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION
        'Ya cargaste un gasto de "%" para %. Si el monto está mal, corregilo desde la tarjeta de recurrentes (no cargues otro).',
        v_recurrente.concepto, to_char(p_fecha_gasto, 'MM/YYYY');
  END;

  -- 0045: gasto pendiente sin skip → genera cuota total. Nace IMPAGA →
  -- cuenta_id NULL (la setea fn_pagar_cuota al pagarla).
  IF v_gasto.fecha_pago IS NULL AND NOT p_skip_cuota_automatica THEN
    INSERT INTO gasto_cuotas (
      club_id, gasto_id, numero, es_anticipo, monto,
      fecha_vencimiento, fecha_pago, medio_pago, turno_caja_id,
      usuario_id
    ) VALUES (
      v_club_id, v_gasto.id, 1, FALSE, v_gasto.monto,
      p_fecha_vencimiento, NULL, NULL, NULL,
      v_usuario_id
    );
  END IF;

  RETURN v_gasto;
END;
$$;

COMMENT ON FUNCTION public.fn_registrar_gasto(
  BIGINT, DECIMAL, DATE, VARCHAR, TEXT, DATE, VARCHAR, BIGINT, DATE, BOOLEAN, BIGINT, BIGINT, BIGINT
) IS
  'Registra un gasto con snapshots de categoría/unidad/proveedor. 0045: cuota
   automática si nace pendiente. 0046/0049: plantilla recurrente uno-por-mes.
   0058: +p_cuenta_id; un gasto pagado directo escribe cuenta_id en gastos.
   0207: +p_unidad_id — override opcional de la unidad (default = la de la
   categoría). Gate: admin O vendedor.';

GRANT EXECUTE ON FUNCTION public.fn_registrar_gasto(
  BIGINT, DECIMAL, DATE, VARCHAR, TEXT, DATE, VARCHAR, BIGINT, DATE, BOOLEAN, BIGINT, BIGINT, BIGINT
) TO authenticated;

-- ----------------------------------------------------------------------------
-- fn_actualizar_gasto — mismo override de unidad al editar un gasto.
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.fn_actualizar_gasto(
  BIGINT, BIGINT, DECIMAL, DATE, DATE, VARCHAR, BIGINT, VARCHAR, TEXT, BIGINT
);

CREATE OR REPLACE FUNCTION public.fn_actualizar_gasto(
  p_gasto_id BIGINT,
  p_categoria_id BIGINT,
  p_monto DECIMAL,
  p_fecha_gasto DATE,
  p_fecha_pago DATE DEFAULT NULL,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_proveedor_id BIGINT DEFAULT NULL,
  p_proveedor_nombre VARCHAR DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_unidad_id BIGINT DEFAULT NULL                            -- ⭐ NUEVO 0207
)
RETURNS public.gastos
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_gasto public.gastos;
  v_categoria public.categorias_gasto;
  v_unidad public.unidades_negocio;
  v_proveedor_nombre VARCHAR;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  v_turno_caja_id BIGINT := NULL;
  v_cuotas_count INT;
  v_monto_anterior DECIMAL;
BEGIN
  v_club_id := current_club_id();

  IF v_club_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('cuentas_por_pagar', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para editar cuentas por pagar.';
  END IF;

  SELECT * INTO v_gasto
  FROM public.gastos
  WHERE id = p_gasto_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El gasto no existe o no pertenece a tu club.';
  END IF;

  -- Para vendedores, esta RPC solo puede corregir una deuda sin pagos,
  -- fuera de órdenes de compra y con cuota única. Las cuotas múltiples se
  -- editan individualmente desde Cuentas por Pagar.
  IF current_user_rol() <> 'admin' AND NOT current_user_is_plataforma_admin() THEN
    IF v_gasto.fecha_pago IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM public.gasto_cuotas gc
         WHERE gc.gasto_id = p_gasto_id AND gc.fecha_pago IS NOT NULL
       ) THEN
      RAISE EXCEPTION 'Solo podés editar gastos pendientes y sin pagos.';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.compras c
      WHERE c.gasto_id = p_gasto_id AND c.club_id = v_club_id
    ) THEN
      RAISE EXCEPTION 'Los gastos de órdenes de compra se corrigen desde la orden de compra.';
    END IF;

    IF (
      SELECT COUNT(*) FROM public.gasto_cuotas gc
      WHERE gc.gasto_id = p_gasto_id AND gc.club_id = v_club_id
    ) <> 1 THEN
      RAISE EXCEPTION 'Editá cada cuota por separado desde Cuentas por Pagar.';
    END IF;

    IF p_fecha_pago IS NOT NULL OR p_medio_pago IS NOT NULL OR p_cuenta_id IS NOT NULL THEN
      RAISE EXCEPTION 'Registrá los pagos desde la acción Pagar de Cuentas por Pagar.';
    END IF;
  END IF;

  IF p_monto IS NULL OR p_monto <= 0 THEN
    RAISE EXCEPTION 'El monto debe ser mayor a 0.';
  END IF;

  IF p_fecha_gasto IS NULL THEN
    RAISE EXCEPTION 'La fecha del gasto es obligatoria.';
  END IF;

  IF (p_fecha_pago IS NOT NULL) <> (p_medio_pago IS NOT NULL) THEN
    RAISE EXCEPTION 'Debés indicar fecha de pago y medio de pago conjuntamente.';
  END IF;

  IF p_medio_pago IS NOT NULL
     AND p_medio_pago NOT IN ('efectivo','transferencia','mp','tarjeta','otro','cuenta_corriente') THEN
    RAISE EXCEPTION 'Medio de pago inválido.';
  END IF;

  SELECT * INTO v_categoria
  FROM public.categorias_gasto
  WHERE id = p_categoria_id AND club_id = v_club_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La categoría indicada no existe.';
  END IF;

  -- ⭐ 0207 — unidad elegida explícitamente (activa, del club) o la de la
  -- categoría. Se permite re-enviar la unidad actual aunque esté inactiva
  -- (preservarla no es "elegir" una unidad dada de baja).
  IF p_unidad_id IS NOT NULL THEN
    SELECT * INTO v_unidad
    FROM public.unidades_negocio
    WHERE id = p_unidad_id AND club_id = v_club_id
      AND (activa = TRUE OR id = v_gasto.unidad_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La unidad de negocio elegida no existe, no está activa o no pertenece a tu club.';
    END IF;
  ELSE
    SELECT * INTO v_unidad
    FROM public.unidades_negocio
    WHERE id = v_categoria.unidad_id AND club_id = v_club_id;
  END IF;

  IF p_proveedor_id IS NOT NULL THEN
    SELECT nombre INTO v_proveedor_nombre
    FROM public.proveedores
    WHERE id = p_proveedor_id AND club_id = v_club_id;
  ELSE
    v_proveedor_nombre := NULLIF(TRIM(COALESCE(p_proveedor_nombre, '')), '');
  END IF;

  IF p_fecha_pago IS NOT NULL THEN
    IF p_cuenta_id IS NOT NULL THEN
      SELECT es_caja_fisica INTO v_es_caja
      FROM public.cuentas
      WHERE id = p_cuenta_id AND club_id = v_club_id;
      v_cuenta_id := p_cuenta_id;
    ELSE
      -- 0182: ya no hay defaults de medio→cuenta; si no eligen cuenta,
      -- queda NULL y el libro la imputa por el trigger de 0181 si aplica.
      v_cuenta_id := NULL;
      v_es_caja := FALSE;
    END IF;

    IF COALESCE(v_es_caja, FALSE) THEN
      v_turno_caja_id := v_gasto.turno_caja_id;
      IF v_turno_caja_id IS NULL THEN
        v_turno_caja_id := current_club_caja_abierta();
      END IF;
    END IF;
  END IF;

  v_monto_anterior := v_gasto.monto;

  UPDATE public.gastos
  SET categoria_id = v_categoria.id,
      categoria_nombre = v_categoria.nombre,
      unidad_id = v_unidad.id,
      unidad_nombre = v_unidad.nombre,
      unidad_tipo = v_unidad.tipo,
      proveedor_id = p_proveedor_id,
      proveedor = v_proveedor_nombre,
      monto = p_monto,
      fecha_gasto = p_fecha_gasto,
      fecha_pago = p_fecha_pago,
      medio_pago = p_medio_pago,
      cuenta_id = v_cuenta_id,
      turno_caja_id = v_turno_caja_id,
      observaciones = p_observaciones
  WHERE id = p_gasto_id
  RETURNING * INTO v_gasto;

  -- 0184: sync de la cuota única (columnas reales: numero/es_anticipo,
  -- NO numero_cuota/total_cuotas que nunca existieron).
  SELECT COUNT(*) INTO v_cuotas_count
  FROM public.gasto_cuotas
  WHERE gasto_id = p_gasto_id AND club_id = v_club_id;

  IF v_cuotas_count = 1 THEN
    UPDATE public.gasto_cuotas
    SET monto = p_monto,
        fecha_vencimiento = COALESCE(p_fecha_pago, p_fecha_gasto),
        fecha_pago = p_fecha_pago,
        medio_pago = p_medio_pago,
        cuenta_id = v_cuenta_id,
        turno_caja_id = v_turno_caja_id
    WHERE gasto_id = p_gasto_id AND club_id = v_club_id;
  ELSIF v_cuotas_count > 1 AND p_monto IS DISTINCT FROM v_monto_anterior THEN
    RAISE EXCEPTION
      'Este gasto tiene varias cuotas: el monto total se edita cuota por cuota desde Cuentas por Pagar.';
  END IF;

  RETURN v_gasto;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_actualizar_gasto(
  BIGINT, BIGINT, DECIMAL, DATE, DATE, VARCHAR, BIGINT, VARCHAR, TEXT, BIGINT, BIGINT
) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
