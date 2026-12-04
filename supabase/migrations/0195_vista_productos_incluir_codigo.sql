-- ============================================================================
-- 0195: Recrear vw_productos_con_stock para incluir `codigo`
-- ============================================================================
--
-- Problema: la vista se creó en 0157 con `SELECT p.*`. En Postgres el `*`
-- de una vista se expande a la lista de columnas AL MOMENTO DE CREARLA.
-- La columna `productos.codigo` se agregó en 0175 sin recrear la vista,
-- así que la vista NO la devuelve: `p.codigo` llega undefined a toda la
-- app → el código no se muestra en cards/filas ni es buscable en
-- mostrador, Productos e Inventario.
--
-- Fix: DROP + CREATE (mismo patrón que 0157) para que `p.*` re-expanda
-- con todas las columnas actuales de `productos`.
-- ============================================================================

BEGIN;

DROP VIEW IF EXISTS public.vw_productos_con_stock;

CREATE VIEW public.vw_productos_con_stock
WITH (security_invoker = true)
AS
SELECT
  p.*,
  COALESCE(SUM(m.cantidad), 0)::INT AS stock_actual
FROM public.productos p
LEFT JOIN public.movimientos_stock m ON m.producto_id = p.id
GROUP BY p.id;

GRANT SELECT ON public.vw_productos_con_stock TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
