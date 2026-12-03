import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { IngresoPorMedioInforme } from '../utils/informeTurno';
import type { MedioPagoInforme } from '../utils/informeTurno';

const currencyCompactFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  notation: 'compact',
  maximumFractionDigits: 1,
});

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

function fmtMoney(n: number): string {
  return currencyFmt.format(Math.round(n));
}

// Misma paleta semántica que el EERR (EERRChartsRow).
const MEDIO_COLOR: Record<MedioPagoInforme, string> = {
  efectivo: '#10b981',
  transferencia: '#3b82f6',
  mp: '#06b6d4',
  tarjeta: '#a855f7',
  otro: '#6b7280',
};

interface RechartTooltipPayload {
  active?: boolean;
  payload?: Array<{ value?: number; payload?: Record<string, unknown> }>;
}

// ─────────────────────────────────────────────────────────────────────
// Barras horizontales: cobros por medio/cuenta (sección Caja del informe)
// ─────────────────────────────────────────────────────────────────────

export function MediosCobroChart({
  items,
  total,
}: {
  items: ReadonlyArray<IngresoPorMedioInforme>;
  total: number;
}) {
  if (items.length === 0) {
    return (
      <div className="flex h-24 items-center justify-center">
        <p className="text-[11px]" style={{ color: 'hsl(var(--inf-muted))' }}>
          Sin cobros registrados.
        </p>
      </div>
    );
  }

  const datos = items.map((m) => ({
    clave: m.clave,
    etiqueta: m.etiqueta,
    monto: m.monto,
    pct:
      total !== 0 ? Math.round((m.monto / Math.abs(total)) * 100) : 0,
    fill: MEDIO_COLOR[m.medio] ?? '#6b7280',
  }));

  return (
    <div className="h-36">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart
          data={datos}
          layout="vertical"
          margin={{ top: 0, right: 8, left: 0, bottom: 0 }}
        >
          <CartesianGrid horizontal={false} stroke="hsl(var(--inf-line))" />
          <XAxis
            type="number"
            tickFormatter={(v: number) => currencyCompactFmt.format(v)}
            stroke="hsl(var(--inf-muted))"
            fontSize={10}
            tickLine={false}
            axisLine={false}
          />
          <YAxis
            type="category"
            dataKey="etiqueta"
            stroke="hsl(var(--inf-muted))"
            fontSize={10}
            width={90}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: string) =>
              v.length > 14 ? `${v.slice(0, 13)}…` : v
            }
          />
          <Tooltip content={<MedioCobroTooltip />} cursor={{ fill: 'hsl(var(--inf-line) / 0.4)' }} />
          <Bar dataKey="monto" radius={[0, 3, 3, 0]} maxBarSize={14}>
            {datos.map((d) => (
              <Cell key={d.clave} fill={d.fill} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function MedioCobroTooltip(props: RechartTooltipPayload) {
  if (!props.active || !props.payload || props.payload.length === 0) return null;
  const item = props.payload[0];
  const payload = item?.payload as
    | { etiqueta: string; monto: number; pct: number; fill: string }
    | undefined;
  if (!payload) return null;
  return (
    <div
      className="space-y-0.5 rounded-md border px-3 py-2 text-xs shadow-md"
      style={{
        borderColor: 'hsl(var(--inf-line))',
        background: 'hsl(var(--inf-card))',
        color: 'hsl(var(--inf-ink))',
      }}
    >
      <p className="flex items-center gap-1.5 font-medium">
        <span
          className="inline-block h-2 w-2 rounded-full"
          style={{ backgroundColor: payload.fill }}
        />
        {payload.etiqueta}
      </p>
      <p className="tabular-nums">{fmtMoney(payload.monto)}</p>
      <p style={{ color: 'hsl(var(--inf-muted))' }}>{payload.pct}% del total</p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────
// Barra apilada 100%: mix de horas ocupadas (fijos / variables / clases)
// ─────────────────────────────────────────────────────────────────────

const MIX_COLORES = {
  fijos: '#1b5e3f',
  variables: '#43a866',
  clases: '#3b82f6',
} as const;

export function MixOcupacionChart({
  fijosPct,
  variablesPct,
  clasesPct,
}: {
  fijosPct: number;
  variablesPct: number;
  clasesPct: number;
}) {
  const total = fijosPct + variablesPct + clasesPct;
  if (total <= 0) return null;

  // Normalizar por si los pct no suman 100 exacto.
  const fila = {
    mix: 1,
    fijos: (fijosPct / total) * 100,
    variables: (variablesPct / total) * 100,
    clases: (clasesPct / total) * 100,
  };

  return (
    <div className="mt-3">
      <div className="h-4">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={[fila]}
            layout="vertical"
            margin={{ top: 0, right: 0, left: 0, bottom: 0 }}
            barCategoryGap="0%"
          >
            <Bar dataKey="fijos" stackId="mix" fill={MIX_COLORES.fijos} isAnimationActive={false} />
            <Bar dataKey="variables" stackId="mix" fill={MIX_COLORES.variables} isAnimationActive={false} />
            <Bar dataKey="clases" stackId="mix" fill={MIX_COLORES.clases} radius={[0, 3, 3, 0]} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px]" style={{ color: 'hsl(var(--inf-muted))' }}>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: MIX_COLORES.fijos }} />
          Fijos {Math.round(fila.fijos)}%
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: MIX_COLORES.variables }} />
          Variables {Math.round(fila.variables)}%
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: MIX_COLORES.clases }} />
          Clases {Math.round(fila.clases)}%
        </span>
      </div>
    </div>
  );
}
