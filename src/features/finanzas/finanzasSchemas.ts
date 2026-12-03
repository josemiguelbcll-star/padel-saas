import { z } from 'zod';
import type { MotivoAnulacionTipo, TipoUnidad } from '@/types/database';

/** Mismo enum que el CHECK de productos.linea/medio_pago en SQL. */
export const MEDIOS_PAGO = ['efectivo', 'transferencia', 'mp', 'tarjeta', 'otro', 'cuenta_corriente', 'mixto'] as const;
export const MEDIO_PAGO_LABEL: Record<(typeof MEDIOS_PAGO)[number], string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  mp: 'Mercado Pago',
  tarjeta: 'Tarjeta',
  otro: 'Otro',
  cuenta_corriente: 'Cuenta Corriente',
  mixto: 'Mixto',
};

/**
 * Deriva el `medio_pago` (taxonomía fija del modelo) desde la cuenta de
 * tesorería elegida. Los diálogos de cobro/pago ya no piden "medio de
 * pago" — el operador elige la CUENTA del club y el medio se deduce:
 *   caja física / tipo efectivo → 'efectivo' (entra al arqueo)
 *   billetera virtual          → 'mp'
 *   banco                      → 'transferencia'
 *   otro                       → 'otro'
 */
export function medioDesdeCuenta(cuenta: {
  tipo: string;
  es_caja_fisica?: boolean | null;
}): (typeof MEDIOS_PAGO)[number] {
  if (cuenta.es_caja_fisica || cuenta.tipo === 'efectivo') return 'efectivo';
  if (cuenta.tipo === 'billetera') return 'mp';
  if (cuenta.tipo === 'banco') return 'transferencia';
  return 'otro';
}

/** Mismo enum que el CHECK de anulaciones.motivo_tipo (0048). */
export const MOTIVOS_ANULACION: readonly MotivoAnulacionTipo[] = [
  'error_monto',
  'error_carga_duplicado',
  'error_medio_pago',
  'devolucion_proveedor',
  'otro',
];

export const MOTIVO_ANULACION_LABEL: Record<MotivoAnulacionTipo, string> = {
  error_monto: 'Error en el monto',
  error_carga_duplicado: 'Cargado por error / duplicado',
  error_medio_pago: 'Error en el medio de pago',
  devolucion_proveedor: 'Devolución del proveedor',
  otro: 'Otro',
};

/** Mismo enum que productos_categoria_segun_linea check. */
export const TIPOS_UNIDAD: readonly TipoUnidad[] = [
  'canchas',
  'clases',
  'buffet',
  'shop',
  'auspicios',
  'membresias',
  'estructura',
  'financiero',
  'torneos',
  'otro',
];

export const TIPO_UNIDAD_LABEL: Record<TipoUnidad, string> = {
  canchas: 'Canchas',
  clases: 'Escuela', // Mostrado como Escuela en el frontend
  buffet: 'Buffet',
  shop: 'Shop',
  auspicios: 'Auspicios',
  membresias: 'Membresías',
  estructura: 'Estructura',
  financiero: 'Financiero',
  torneos: 'Torneos y Eventos',
  otro: 'Otro',
};

/** Para el listado: los 4 tipos con fuente automática (uno por club). */
export const TIPOS_AUTOMATICOS: readonly TipoUnidad[] = [
  'canchas',
  'clases',
  'buffet',
  'shop',
];

// ─── Schema: registrar gasto ─────────────────────────────────────────

export const registrarGastoSchema = z
  .object({
    categoria_id: z
      .number({ invalid_type_error: 'Elegí una categoría.' })
      .int()
      .positive('Elegí una categoría.'),
    monto: z
      .number({ invalid_type_error: 'Ingresá un monto válido.' })
      .positive('El monto debe ser mayor a 0.'),
    fecha_gasto: z
      .string()
      .min(1, 'La fecha del gasto es obligatoria.'),
    proveedor: z.string().trim().max(120, 'Máx. 120 caracteres.').optional(),
    observaciones: z.string().trim().max(2000, 'Máx. 2000 caracteres.').optional(),
    pagado: z.boolean(),
    medio_pago: z.enum(MEDIOS_PAGO).optional(),
    fecha_pago: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.pagado) {
      if (!data.medio_pago) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['medio_pago'],
          message: 'Elegí un medio de pago.',
        });
      }
      if (!data.fecha_pago) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fecha_pago'],
          message: 'Elegí la fecha de pago.',
        });
      }
    }
  });

export type RegistrarGastoFormValues = z.infer<typeof registrarGastoSchema>;

// ─── Schema: registrar otro ingreso ──────────────────────────────────

export const registrarOtroIngresoSchema = z
  .object({
    unidad_id: z
      .number({ invalid_type_error: 'Elegí una unidad.' })
      .int()
      .positive('Elegí una unidad.'),
    concepto: z
      .string()
      .trim()
      .min(1, 'El concepto es obligatorio.')
      .max(200, 'Máx. 200 caracteres.'),
    monto: z
      .number({ invalid_type_error: 'Ingresá un monto válido.' })
      .positive('El monto debe ser mayor a 0.'),
    fecha: z.string().min(1, 'La fecha es obligatoria.'),
    observaciones: z.string().trim().max(2000, 'Máx. 2000 caracteres.').optional(),
    cobrado: z.boolean(),
    medio_pago: z.enum(MEDIOS_PAGO).optional(),
    fecha_cobro: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.cobrado) {
      if (!data.medio_pago) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['medio_pago'],
          message: 'Elegí un medio de pago.',
        });
      }
      if (!data.fecha_cobro) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fecha_cobro'],
          message: 'Elegí la fecha de cobro.',
        });
      }
    }
  });

export type RegistrarOtroIngresoFormValues = z.infer<typeof registrarOtroIngresoSchema>;

// ─── Schema: unidad de negocio (ABM) ─────────────────────────────────

export const unidadSchema = z.object({
  nombre: z
    .string()
    .trim()
    .min(1, 'El nombre es obligatorio.')
    .max(80, 'Máx. 80 caracteres.'),
  tipo: z.enum(['canchas', 'clases', 'buffet', 'shop', 'auspicios', 'membresias', 'estructura', 'financiero', 'torneos', 'otro'], {
    errorMap: () => ({ message: 'Elegí un tipo válido.' }),
  }),
  activa: z.boolean(),
});

export type UnidadFormValues = z.infer<typeof unidadSchema>;

// ─── Schema: categoría de gasto (ABM) ────────────────────────────────

export const COSTO_CLASIFICACIONES = ['DIRECT_MERCHANDISE', 'DIRECT_OTHER', 'STRUCTURE', 'FINANCIAL'] as const;
export const COSTO_CLASIFICACION_LABEL: Record<(typeof COSTO_CLASIFICACIONES)[number], string> = {
  DIRECT_MERCHANDISE: 'Costo Directo - Mercadería',
  DIRECT_OTHER: 'Costo Directo - Otros (profesores, premios, etc.)',
  STRUCTURE: 'Gasto de Estructura / Fijo',
  FINANCIAL: 'Gasto Financiero (comisiones, intereses)',
};

export const categoriaGastoSchema = z.object({
  nombre: z
    .string()
    .trim()
    .min(1, 'El nombre es obligatorio.')
    .max(80, 'Máx. 80 caracteres.'),
  unidad_id: z
    .number({ invalid_type_error: 'Elegí una unidad.' })
    .int()
    .positive('Elegí una unidad.'),
  clasificacion: z.enum(COSTO_CLASIFICACIONES, {
    errorMap: () => ({ message: 'Elegí una clasificación válida.' }),
  }),
  activa: z.boolean(),
});

export type CategoriaGastoFormValues = z.infer<typeof categoriaGastoSchema>;

// ─── Schema: ingreso recurrente (plantilla) ──────────────────────────

export const ingresoRecurrenteSchema = z.object({
  concepto: z
    .string()
    .trim()
    .min(1, 'El concepto es obligatorio.')
    .max(120, 'Máx. 120 caracteres.'),
  unidad_id: z
    .number({ invalid_type_error: 'Elegí una unidad.' })
    .int()
    .positive('Elegí una unidad.'),
  monto_estimado: z
    .number({ invalid_type_error: 'Ingresá un monto válido.' })
    .positive('El monto estimado debe ser mayor a 0.'),
  dia_vencimiento: z
    .number({ invalid_type_error: 'Ingresá un día válido.' })
    .int()
    .min(1, 'El día debe ser entre 1 y 31.')
    .max(31, 'El día debe ser entre 1 y 31.'),
  observaciones: z.string().trim().max(2000, 'Máx. 2000 caracteres.').optional(),
});

export type IngresoRecurrenteFormValues = z.infer<typeof ingresoRecurrenteSchema>;

