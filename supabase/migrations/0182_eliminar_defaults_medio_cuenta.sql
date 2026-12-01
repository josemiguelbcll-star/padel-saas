-- ============================================================================
-- 0182_eliminar_defaults_medio_cuenta.sql
--
-- Decisión de producto: SE ELIMINA el concepto "cuenta por defecto por
-- medio de pago". Los clubes definen sus cuentas (Tesorería) y al cobrar
-- el operador ELIGE la cuenta — ya no hay asignación implícita por medio.
--
-- Esta migración vacía medio_cuenta_default para TODOS los clubes.
--
-- Qué cubre la eliminación (verificado):
--   - Cobros: las RPCs resuelven cuenta_id por p_cuenta_id explícito o por
--     medio_cuenta_default. Sin defaults, si el caller no manda cuenta:
--       * medio 'efectivo' → el trigger de 0181 asigna la cuenta
--         es_caja_fisica activa (el arqueo nunca descuadra).
--       * otro medio → cuenta_id NULL (igual que un "sin asignar" hoy).
--     El frontend ya envía cuenta_id explícita en todos los flujos de
--     cobro (selector de cuenta en cada dialog).
--   - Vistas del libro: la rama caja_manual usa COALESCE(cm.cuenta_id,
--     mcd.cuenta_id) — las filas históricas ya tienen cm.cuenta_id
--     backfilleado en 0181, así que el fallback a mcd queda sin efecto.
--   - fn_cerrar_caja / arqueo: nunca usó mcd (cuenta por es_caja_fisica).
--   - fn_transferencias_dia / informes: leen cuenta_id directo.
--
-- La tabla NO se dropea: las vistas y RPCs la siguen consultando (devuelve
-- vacío) y queda disponible si algún día se quiere reintroducir el concepto.
-- El guard de coherencia medio↔cuenta de 0181 sigue activo para filas
-- futuras.
--
-- ============================================================================

BEGIN;

DELETE FROM public.medio_cuenta_default;

COMMIT;

-- ============================================================================
-- FIN 0182_eliminar_defaults_medio_cuenta.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIÓN POST-MIGRACIÓN
-- ============================================================================
-- SELECT COUNT(*) FROM medio_cuenta_default;  -- esperado: 0
--
-- Probar un cobro con cada medio eligiendo cuenta explícita → la cuenta
-- elegida debe aparecer en Movimientos de cuenta y Transferencias.
-- Cobro en efectivo sin cuenta explícita → debe caer en la cuenta de
-- caja física (trigger 0181) y entrar al arqueo.
