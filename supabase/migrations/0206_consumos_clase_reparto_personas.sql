-- ============================================================================
-- 0206 — Consumos de clase divididos entre un subconjunto de alumnos
-- ----------------------------------------------------------------------------
-- Hasta acá un consumo de clase era: de un alumno (clase_alumno_id) o
-- grupal (NULL → se prorratea entre TODOS los alumnos de la ocurrencia).
-- No había forma de cargar "un agua para dos" en una clase de 6.
--
-- Espejo del modelo de turnos (0136): columna clase_alumnos_ids BIGINT[]
-- con los IDs de clase_ocurrencia_alumnos entre quienes se divide en
-- partes iguales. El stock se descuenta una sola vez por el consumo
-- completo; la división es sólo contable (deuda por alumno).
--
--   - clase_alumno_id NOT NULL      → 100% a ese alumno (sin cambios)
--   - clase_alumno_id NULL + array vacío → grupal entre todos (sin cambios)
--   - clase_alumno_id NULL + array con 2+ IDs → dividido entre esos
-- ============================================================================

BEGIN;

ALTER TABLE public.clase_consumos
  ADD COLUMN IF NOT EXISTS clase_alumnos_ids BIGINT[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.clase_consumos.clase_alumnos_ids IS
  'IDs de clase_ocurrencia_alumnos entre quienes se divide el consumo en partes iguales (2+). Vacío = grupal entre todos o consumo individual según clase_alumno_id.';

-- Re-definir con el nuevo parámetro. Se dropea la firma vieja de 5 params
-- para no dejar overloads ambiguos en PostgREST; los callers que mandan
-- los 5 named params siguen funcionando porque el 6to tiene DEFAULT NULL.
DROP FUNCTION IF EXISTS public.fn_cargar_consumo_clase(BIGINT, DATE, BIGINT, INT, BIGINT);

CREATE OR REPLACE FUNCTION public.fn_cargar_consumo_clase(
  p_clase_id BIGINT,
  p_fecha DATE,
  p_producto_id BIGINT,
  p_cantidad INT,
  p_clase_alumno_id BIGINT DEFAULT NULL,
  p_clase_alumnos_ids BIGINT[] DEFAULT NULL
)
RETURNS clase_consumos
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_producto productos;
  v_consumo clase_consumos;
  v_stock INT;
  v_alumnos_ids BIGINT[];
  v_cantidad_alumnos INT;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('reservas', 'editar')
     AND NOT has_user_permission('mostrador', 'editar')
     AND current_user_rol() NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para cargar consumos a la clase.';
  END IF;

  IF p_cantidad IS NULL OR p_cantidad <= 0 THEN
    RAISE EXCEPTION 'La cantidad debe ser mayor a 0.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM clases WHERE id = p_clase_id AND club_id = v_club_id) THEN
    RAISE EXCEPTION 'La clase no existe.';
  END IF;

  -- Asignación: individual (clase_alumno_id) XOR división (array 2+).
  v_alumnos_ids := COALESCE(p_clase_alumnos_ids, '{}');
  IF p_clase_alumno_id IS NOT NULL AND cardinality(v_alumnos_ids) > 0 THEN
    RAISE EXCEPTION 'El consumo no puede ser individual y dividido a la vez.';
  END IF;

  IF p_clase_alumno_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM clase_ocurrencia_alumnos
      WHERE id = p_clase_alumno_id AND clase_id = p_clase_id AND fecha = p_fecha AND club_id = v_club_id
    ) THEN
      RAISE EXCEPTION 'El alumno especificado no pertenece a esta clase en esta fecha.';
    END IF;
  ELSIF cardinality(v_alumnos_ids) > 0 THEN
    IF cardinality(v_alumnos_ids) < 2 THEN
      RAISE EXCEPTION 'Para dividir un consumo elegí al menos 2 alumnos (o asignalo a uno solo).';
    END IF;
    -- Sin duplicados
    SELECT COUNT(DISTINCT x) INTO v_cantidad_alumnos FROM unnest(v_alumnos_ids) AS x;
    IF v_cantidad_alumnos <> cardinality(v_alumnos_ids) THEN
      RAISE EXCEPTION 'La lista de alumnos para dividir tiene repetidos.';
    END IF;
    -- Todos deben ser alumnos de esta ocurrencia
    SELECT COUNT(*) INTO v_cantidad_alumnos
    FROM clase_ocurrencia_alumnos a
    WHERE a.club_id = v_club_id
      AND a.clase_id = p_clase_id
      AND a.fecha = p_fecha
      AND a.id = ANY(v_alumnos_ids);
    IF v_cantidad_alumnos <> cardinality(v_alumnos_ids) THEN
      RAISE EXCEPTION 'Alguno de los alumnos elegidos no pertenece a esta clase en esta fecha.';
    END IF;
    -- Normalizar: ordenado y sin nulos para que el prorrateo sea determinista
    SELECT ARRAY(SELECT DISTINCT x FROM unnest(v_alumnos_ids) AS x ORDER BY x)
      INTO v_alumnos_ids;
  END IF;

  SELECT * INTO v_producto
  FROM productos
  WHERE id = p_producto_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El producto no existe o está inactivo.';
  END IF;

  IF NOT v_producto.activo THEN
    RAISE EXCEPTION 'El producto "%" está desactivado, no se puede vender.', v_producto.nombre;
  END IF;

  SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock
  FROM movimientos_stock
  WHERE producto_id = v_producto.id;

  IF v_stock < p_cantidad THEN
    RAISE EXCEPTION 'Stock insuficiente para % (disponible: %, solicitado: %).',
      v_producto.nombre, v_stock, p_cantidad;
  END IF;

  INSERT INTO clase_consumos (
    club_id, clase_id, fecha, producto_id,
    producto_nombre, precio_unitario, costo_unitario,
    cantidad, subtotal, linea, usuario_id,
    clase_alumno_id, clase_alumnos_ids
  ) VALUES (
    v_club_id, p_clase_id, p_fecha, v_producto.id,
    v_producto.nombre, v_producto.precio, v_producto.costo,
    p_cantidad, v_producto.precio * p_cantidad, v_producto.linea, v_usuario_id,
    p_clase_alumno_id, v_alumnos_ids
  )
  RETURNING * INTO v_consumo;

  INSERT INTO movimientos_stock (
    club_id, producto_id, cantidad, fuente,
    clase_consumo_id, observaciones, usuario_id
  ) VALUES (
    v_club_id, v_producto.id, -p_cantidad, 'consumo_clase',
    v_consumo.id, format('Consumo en clase #%s fecha %s', p_clase_id, p_fecha), v_usuario_id
  );

  RETURN v_consumo;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cargar_consumo_clase(BIGINT, DATE, BIGINT, INT, BIGINT, BIGINT[]) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
