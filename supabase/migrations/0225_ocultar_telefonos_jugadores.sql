-- ============================================================================
-- 0225_ocultar_telefonos_jugadores.sql
--
-- NO CORRER hasta que la web nueva esté en producción y los usuarios de la app
-- instalada (Android/iOS) la hayan actualizado: las versiones viejas leen y
-- guardan `telefono` directo de la tabla y dejarían de poder editar el perfil.
--
-- Hoy cualquier jugador con sesión puede leer el teléfono de todos.
-- La app nueva usa fn_mi_telefono() y fn_guardar_perfil_jugador() (0224).
-- ============================================================================

BEGIN;
REVOKE SELECT ON public.jugadores_app FROM anon, authenticated;
GRANT SELECT (id, auth_user_id, nombre_display, nombre_corto, foto_url, zona, rating,
  partidos_jugados, partidos_ganados, activo, created_at, updated_at, alias, genero, categoria)
  ON public.jugadores_app TO authenticated;
COMMIT;
