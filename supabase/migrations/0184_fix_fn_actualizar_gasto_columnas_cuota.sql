-- ============================================================================
-- 0184_fix_fn_actualizar_gasto_columnas_cuota.sql
--
-- BUG PREEXISTENTE (desde 0105): fn_actualizar_gasto actualizaba
-- gasto_cuotas filtrando por `numero_cuota` y `total_cuotas`, columnas que
-- NUNCA existieron en la tabla (el schema real es `numero` + `es_anticipo`,
-- sin total_cuotas — ver 0045). Resultado: editar un gasto desde Finanzas
-- siempre fallaba con:
--   42703: column "numero_cuota" does not exist
--
-- Fix: mismo cuerpo vigente de 0168, corrigiendo el UPDATE final:
--   - Si el gasto tiene EXACTAMENTE 1 cuota → se sincroniza (monto,
--     vencimiento, pago, cuenta, turno).
--   - Si tiene VARIAS cuotas y cambia el monto → error claro: el total
--     de la deuda se edita cuota por cuota desde Cuentas por Pagar
--     (fn_actualizar_cuota_cxp ya existe para eso). Sin este guard,
--     gastos.monto quedaría desincronizado de SUM(cuotas).
--   - Si tiene varias cuotas y NO cambia el monto (solo categoría,
--     proveedor, observaciones…) → se permite, las cuotas no se tocan.
--
-- ============================================================================

BEGIN;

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
  p_cuenta_id BIGINT DEFAULT NULL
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

  SELECT * INTO v_unidad
  FROM public.unidades_negocio
  WHERE id = v_categoria.unidad_id AND club_id = v_club_id;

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
  BIGINT, BIGINT, DECIMAL, DATE, DATE, VARCHAR, BIGINT, VARCHAR, TEXT, BIGINT
) TO authenticated;

COMMIT;

-- ============================================================================
-- FIN 0184_fix_fn_actualizar_gasto_columnas_cuota.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIÓN POST-MIGRACIÓN
-- ============================================================================
-- 1. Editar un gasto de cuota única desde Finanzas → guarda OK y la cuota
--    queda sincronizada (mismo monto/vencimiento/pago).
-- 2. Editar un gasto SIN cuotas (legacy) → guarda OK, no toca gasto_cuotas.
-- 3. Editar un gasto con VARIAS cuotas cambiando el monto → error pidiendo
--    editar desde Cuentas por Pagar (no desincroniza la deuda).
-- 4. Editar un gasto con varias cuotas SIN cambiar el monto (categoría,
--    proveedor, observaciones) → guarda OK.
