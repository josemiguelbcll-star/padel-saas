-- ============================================================================
-- 0221_fn_eliminar_oc.sql
-- Eliminación física (hard delete) de una Orden de Compra — admin only.
--
-- Problema: una OC recibida genera una cadena de datos (compra_items,
-- movimientos_stock, gasto, gasto_cuotas con sus pagos, compra_correcciones).
-- Si la OC se cargó en el club equivocado (o es un error de carga), no había
-- forma de sacarla: fn_cancelar_oc solo aplica a 'pedida' y fn_anular_gasto
-- bloquea los gastos que vienen de una OC ("acción no disponible todavía").
--
-- fn_eliminar_oc borra la cadena completa en una transacción:
--   1. compra_correcciones (auditoría de correcciones de ESA compra)
--   2. compra_items + movimientos_stock (el stock es SUM(movimientos) →
--      al borrar las entradas el stock se corrige solo)
--   3. compras — la fila se borra ANTES que el gasto porque el CHECK
--      compras_estado_gasto_coherencia exige gasto_id NOT NULL en
--      'recibida': no se puede poner NULL, hay que eliminar la fila.
--   4. gasto_cuotas + gastos del gasto_id (pagos dejan de contar)
--
-- SECURITY DEFINER porque gastos / gasto_cuotas / compras no tienen policy
-- DELETE (las finanzas son append-only por diseño). El gate admin +
-- current_club_id() se evalúa con el JWT del caller, así que la función
-- sigue siendo inalcanzable para no-admins y no cruza de club.
--
-- Guardas:
--   - admin only, sesión activa, motivo obligatorio (queda en el return).
--   - Rechaza si el gasto/cuotas tienen filas en `anulaciones` (RESTRICT las
--     dejaría huérfanas) — ese caso requiere limpieza manual.
--
-- OJO (limitación conocida): productos.costo promedia el PPP de todas las
-- compras; al borrar la OC el costo NO se recalcula hacia atrás. Si el club
-- cargó la OC en el club equivocado, el costo del club afectado queda con el
-- promedio que incluía esa compra — corregir a mano si importa.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION fn_eliminar_oc(
  p_compra_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_compra compras;
  v_gasto_id BIGINT;
  v_motivo TEXT;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF current_user_rol() <> 'admin' THEN
    RAISE EXCEPTION 'Solo el administrador puede eliminar órdenes de compra.';
  END IF;

  v_motivo := NULLIF(TRIM(COALESCE(p_motivo, '')), '');
  IF v_motivo IS NULL THEN
    RAISE EXCEPTION 'Contanos brevemente por qué se elimina la OC.';
  END IF;

  SELECT * INTO v_compra
  FROM compras
  WHERE id = p_compra_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La OC no existe o no pertenece a tu club.';
  END IF;

  v_gasto_id := v_compra.gasto_id;

  -- ── Cadena financiera (solo si la OC generó gasto) ─────────────────
  IF v_gasto_id IS NOT NULL THEN
    -- Las anulaciones referencian gastos/gasto_cuotas con ON DELETE
    -- RESTRICT: si existen, el DELETE físico fallaría igual — mejor
    -- explicar por qué antes de intentar.
    IF EXISTS (
      SELECT 1 FROM anulaciones a
      WHERE a.club_id = v_club_id
        AND (
          a.gasto_id = v_gasto_id
          OR a.gasto_cuota_id IN (
            SELECT gc.id FROM gasto_cuotas gc WHERE gc.gasto_id = v_gasto_id
          )
        )
    ) THEN
      RAISE EXCEPTION
        'Esta OC tiene pagos o gastos con anulaciones registradas. No se puede borrar físicamente — revisá el caso a mano en la base.';
    END IF;
  END IF;

  -- ── Hijos de compras (RESTRICT: primero los hijos, después la madre) ─
  DELETE FROM compra_correcciones
  WHERE compra_id = v_compra.id AND club_id = v_club_id;

  DELETE FROM compra_items
  WHERE compra_id = v_compra.id AND club_id = v_club_id;

  -- stock_actual es SUM(movimientos_stock): borrar las entradas de esta
  -- compra revierte el ingreso de stock automáticamente.
  DELETE FROM movimientos_stock
  WHERE compra_id = v_compra.id AND club_id = v_club_id;

  -- ── La OC misma — ANTES del gasto: el CHECK
  --    compras_estado_gasto_coherencia prohíbe gasto_id NULL en
  --    'recibida', así que no se puede soltar la FK; se borra la fila.
  DELETE FROM compras WHERE id = v_compra.id;

  -- ── Cadena financiera (solo si la OC generó gasto) ─────────────────
  IF v_gasto_id IS NOT NULL THEN
    -- Borra TODAS las cuotas (pagas y pendientes) y el gasto madre.
    -- Al desaparecer las filas, el libro mayor (v_movimientos_cuenta) deja
    -- de contar los pagos: "no contar" literal.
    DELETE FROM gasto_cuotas
    WHERE gasto_id = v_gasto_id AND club_id = v_club_id;

    DELETE FROM gastos
    WHERE id = v_gasto_id AND club_id = v_club_id;
  END IF;

  -- Snapshot para que la UI confirme qué se borró (la fila ya no existe).
  RETURN jsonb_build_object(
    'id', v_compra.id,
    'estado', v_compra.estado,
    'monto_total', v_compra.monto_total,
    'monto_neto_oc', v_compra.monto_neto_oc,
    'proveedor_id', v_compra.proveedor_id,
    'motivo', v_motivo
  );
END;
$$;

COMMENT ON FUNCTION fn_eliminar_oc(BIGINT, TEXT) IS
  'Borra físicamente una OC y toda su cadena: compra_items, movimientos '
  'de stock (revierte el ingreso de stock, que es SUM de movimientos), '
  'compra_correcciones, y si estaba recibida también el gasto + todas sus '
  'cuotas (pagas y pendientes → dejan de contar en caja/CxP/EERR). '
  'Motivo obligatorio. Admin only, SECURITY DEFINER (las tablas de '
  'finanzas no tienen DELETE policy por diseño). Rechaza si hay '
  'anulaciones registradas sobre el gasto/cuotas. 0221.';

GRANT EXECUTE ON FUNCTION fn_eliminar_oc(BIGINT, TEXT) TO authenticated;

COMMIT;

-- ============================================================================
-- VERIFICACIÓN — correr en el SQL Editor:
--   SELECT fn_eliminar_oc(<id_oc>, 'Cargada en el club equivocado');
-- Después revisar: Inventario → Movimientos (no aparece la entrada),
-- Finanzas → Gastos/CxP (no aparece el gasto ni las cuotas), y que el
-- stock de los productos volvió a su valor anterior.
-- ============================================================================
