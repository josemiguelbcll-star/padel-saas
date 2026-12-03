-- ============================================================================
-- 0192: Quitar bypass de admin de plataforma en tablas de plata (RLS)
-- ============================================================================
--
-- Problema: varias políticas de tablas de cobros tenían
--   club_id = current_club_id() OR current_user_is_plataforma_admin()
--
-- `current_club_id()` YA devuelve el club impersonado cuando un admin de
-- plataforma entra a un club (fn_impersonar_club_plataforma, migración 0119).
-- El `OR current_user_is_plataforma_admin()` hacía que, AUNQUE estuviera
-- impersonando, el admin viera las filas de TODOS los clubes → los informes,
-- gráficos del EERR y libros de cuentas mezclaban datos de clubes ajenos.
--
-- El panel de Plataforma NO se ve afectado: consume datos cross-club vía RPCs
-- SECURITY DEFINER (clubes_resumen_plataforma, etc.), no con queries directas
-- a estas tablas. Las policies de `clubes` y `usuarios` (que sí necesitan el
-- bypass para listar clubes/usuarios de la plataforma) NO se tocan.
--
-- Después de esta migración, un admin impersonando un club ve EXACTAMENTE lo
-- mismo que un usuario de ese club en todas las pantallas.
-- ============================================================================

BEGIN;

-- 1. venta_pagos (creada en 0130)
DROP POLICY IF EXISTS "venta_pagos_select" ON public.venta_pagos;
CREATE POLICY "venta_pagos_select"
  ON public.venta_pagos FOR SELECT TO authenticated
  USING (club_id = current_club_id());

DROP POLICY IF EXISTS "venta_pagos_insert" ON public.venta_pagos;
CREATE POLICY "venta_pagos_insert"
  ON public.venta_pagos FOR INSERT TO authenticated
  WITH CHECK (club_id = current_club_id());

-- 2. venta_pagos_reversiones (creada en 0150)
DROP POLICY IF EXISTS "venta_pagos_reversiones_select" ON public.venta_pagos_reversiones;
CREATE POLICY "venta_pagos_reversiones_select"
  ON public.venta_pagos_reversiones FOR SELECT TO authenticated
  USING (club_id = current_club_id());

-- 3. ventas_correcciones (creada en 0150)
DROP POLICY IF EXISTS "ventas_correcciones_select" ON public.ventas_correcciones;
CREATE POLICY "ventas_correcciones_select"
  ON public.ventas_correcciones FOR SELECT TO authenticated
  USING (club_id = current_club_id());

-- 4. buffet_mesa_cobros (creada en 0188)
DROP POLICY IF EXISTS "mesa_cobros_select" ON public.buffet_mesa_cobros;
CREATE POLICY "mesa_cobros_select"
  ON public.buffet_mesa_cobros FOR SELECT TO authenticated
  USING (club_id = current_club_id());

COMMIT;

NOTIFY pgrst, 'reload schema';
