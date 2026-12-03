-- ============================================================================
-- 0191 — Eliminar el fallback a medio_cuenta_default del libro mayor
--
-- Contexto: 0182 vació medio_cuenta_default ("cada club carga sus cuentas,
-- el operador elige la cuenta al cobrar"). Pero las vistas del libro
-- seguían teniendo un LEFT JOIN a medio_cuenta_default como fallback para
-- caja_movimientos_manuales sin cuenta_id — código muerto que devolvía
-- NULL (la tabla está vacía) pero que conceptualmente sigue "buscando una
-- cuenta por defecto".
--
-- Esta migración recrea las dos vistas SIN ese fallback: un movimiento
-- manual de caja solo impacta el libro si tiene cuenta_id explícita.
-- Comportamiento idéntico hoy (mcd está vacío → el COALESCE ya daba NULL),
-- pero el modelo queda explícito: las cuentas son las del club, sin defaults.
-- ============================================================================

BEGIN;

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
  FROM public.transferencias tr;

COMMENT ON VIEW public.v_movimientos_cuenta IS
  'Libro mayor derivado de tesorería. Las cuentas son las cargadas por el
   club — no hay defaults (medio_cuenta_default eliminado en 0182/0191).
   0190: + retiros con cuenta de origen (activo=TRUE — la anulación
   devuelve la plata).';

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
    AND r.activo = TRUE;

COMMENT ON VIEW public.v_movimientos_cuenta_detalle_sin_reversion IS
  'Detalle del libro mayor sin reversiones de venta. Cuentas = las del club
   (sin defaults). 0190: + rama retiro; 0191: caja_manual solo con
   cuenta_id explícita.';

NOTIFY pgrst, 'reload schema';

COMMIT;
