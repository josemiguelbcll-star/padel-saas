import { useEffect, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useCerrarCaja } from './hooks/useCerrarCaja';
import { useCuentas } from '@/features/configuracion/hooks/useCuentas';
import {
  useResumenCajaAbierta,
  type ResumenCaja,
} from './hooks/useResumenCajaAbierta';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const schema = z.object({
  efectivoContado: z
    .number({ invalid_type_error: 'Ingresá un número válido.' })
    .nonnegative('El efectivo contado no puede ser negativo.'),
  observaciones: z
    .string()
    .trim()
    .max(2000, 'Observaciones demasiado largas.')
    .optional(),
});

interface CerrarCajaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  turnoCajaId: number;
}

/**
 * Modal de cierre con arqueo. Muestra el desglose en vivo
 * (apertura + entradas − salidas = esperado), pide el efectivo contado,
 * y previsualiza la diferencia (contado − esperado) ANTES de confirmar.
 *
 * El cierre real lo hace `fn_cerrar_caja` server-side con lock atómico
 * (re-calcula el esperado por las dudas — el preview del frontend es
 * solo informativo).
 */
export function CerrarCajaDialog({
  open,
  onOpenChange,
  turnoCajaId,
}: CerrarCajaDialogProps) {
  const resumenQuery = useResumenCajaAbierta(turnoCajaId);
  const cuentasQuery = useCuentas();
  const cerrar = useCerrarCaja();
  const [contadoStr, setContadoStr] = useState('');
  const [observaciones, setObservaciones] = useState('');
  const [difAccion, setDifAccion] = useState<'' | 'dejar_en_caja' | 'retirado'>('');
  const [difCuentaId, setDifCuentaId] = useState<number | null>(null);
  const [difMotivo, setDifMotivo] = useState('');
  // 0190: qué pasa con el efectivo contado (los 3 casos del arqueo)
  const [contadoAccion, setContadoAccion] = useState<'' | 'pasa' | 'retiro' | 'deposito'>('pasa');
  const [contadoMontoStr, setContadoMontoStr] = useState('');
  const [contadoCuentaId, setContadoCuentaId] = useState<number | null>(null);
  // 0205: cuenta de origen del retiro (default = caja física).
  const [retiroCuentaId, setRetiroCuentaId] = useState<number | null>(null);
  const [errors, setErrors] = useState<
    Partial<
      Record<
        | 'efectivoContado'
        | 'observaciones'
        | 'difAccion'
        | 'difCuenta'
        | 'difMotivo'
        | 'contadoMonto'
        | 'contadoCuenta'
        | 'form',
        string
      >
    >
  >({});

  const pending = cerrar.isPending;
  const resumen = resumenQuery.data;

  useEffect(() => {
    if (open) {
      setContadoStr('');
      setObservaciones('');
      setDifAccion('');
      setDifCuentaId(null);
      setDifMotivo('');
      setContadoAccion('pasa');
      setContadoMontoStr('');
      setContadoCuentaId(null);
      setRetiroCuentaId(null);
      setErrors({});
    }
  }, [open]);

  function handleOpenChange(next: boolean): void {
    if (pending) return;
    onOpenChange(next);
  }

  // Preview de diferencia client-side (la RPC recalcula al cerrar).
  const contadoNum =
    contadoStr.trim() === '' || isNaN(Number(contadoStr))
      ? null
      : Number(contadoStr);
  const diferenciaPreview =
    contadoNum !== null && resumen ? contadoNum - resumen.esperado : null;
  const hayDiferencia =
    diferenciaPreview !== null && Math.abs(diferenciaPreview) > 0.01;
  const esSobrante = (diferenciaPreview ?? 0) > 0.01;
  const cuentasActivas = (cuentasQuery.data ?? []).filter((c) => c.activa);
  const cuentasNoCaja = cuentasActivas.filter((c) => !c.es_caja_fisica);
  const cuentaCajaFisica = cuentasActivas.find((c) => c.es_caja_fisica) ?? null;
  // 0205: origen del retiro — default la caja física si no se eligió otra.
  const retiroCuentaEffective = retiroCuentaId ?? cuentaCajaFisica?.id ?? null;

  // 0190: salida del efectivo contado → próxima apertura = contado − salida.
  const hayContado = contadoNum !== null && contadoNum > 0.005;
  const salidaMontoNum =
    contadoMontoStr.trim() === '' || isNaN(Number(contadoMontoStr))
      ? null
      : Number(contadoMontoStr);
  const saleEfectivo =
    hayContado && contadoAccion !== 'pasa' && contadoAccion !== '';
  const salidaEfectivo = saleEfectivo
    ? (salidaMontoNum ?? contadoNum ?? 0)
    : 0;
  const proximaApertura =
    contadoNum !== null ? Math.max(0, contadoNum - salidaEfectivo) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setErrors({});

    const parsed = schema.safeParse({
      efectivoContado: contadoNum === null ? NaN : contadoNum,
      observaciones: observaciones.trim() === '' ? undefined : observaciones,
    });
    if (!parsed.success) {
      const fe: typeof errors = {};
      for (const issue of parsed.error.issues) {
        const path = issue.path[0];
        if (path === 'efectivoContado' || path === 'observaciones') {
          fe[path] = issue.message;
        }
      }
      setErrors(fe);
      return;
    }

    // 0183: si hay diferencia hay que declarar qué pasó con la plata.
    const fe2: typeof errors = {};
    if (hayDiferencia) {
      if (difMotivo.trim() === '') {
        fe2.difMotivo = 'Indicá el motivo de la diferencia.';
      }
      if (esSobrante) {
        if (difAccion === '') {
          fe2.difAccion = 'Elegí qué pasó con el sobrante.';
        } else if (difAccion === 'retirado' && difCuentaId === null) {
          fe2.difCuenta = 'Elegí la cuenta donde se depositó el sobrante.';
        }
      }
    }

    // 0190: validación de la salida del contado.
    if (saleEfectivo) {
      if (salidaMontoNum !== null && salidaMontoNum <= 0) {
        fe2.contadoMonto = 'El monto que sale debe ser mayor a 0.';
      }
      if (salidaMontoNum !== null && contadoNum !== null && salidaMontoNum > contadoNum + 0.005) {
        fe2.contadoMonto = 'No puede superar el efectivo contado.';
      }
      if (contadoAccion === 'deposito' && contadoCuentaId === null) {
        fe2.contadoCuenta = 'Elegí la cuenta donde se deposita.';
      }
    }
    if (Object.keys(fe2).length > 0) {
      setErrors(fe2);
      return;
    }

    try {
      await cerrar.mutateAsync({
        turnoCajaId,
        efectivoContado: parsed.data.efectivoContado,
        observaciones: parsed.data.observaciones,
        diferenciaAccion:
          hayDiferencia && esSobrante && difAccion !== '' ? difAccion : null,
        diferenciaCuentaId:
          hayDiferencia && difCuentaId !== null ? difCuentaId : null,
        diferenciaMotivo:
          hayDiferencia && difMotivo.trim() !== '' ? difMotivo.trim() : null,
        contadoAccion: saleEfectivo ? contadoAccion : 'pasa',
        contadoMonto: saleEfectivo ? salidaEfectivo : null,
        contadoCuentaId:
          saleEfectivo && contadoAccion === 'deposito'
            ? contadoCuentaId
            : saleEfectivo && contadoAccion === 'retiro'
              ? retiroCuentaEffective
              : null,
      });
      onOpenChange(false);
    } catch (err) {
      setErrors({
        form: err instanceof Error ? err.message : 'No pudimos cerrar la caja.',
      });
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Cerrar caja con arqueo</DialogTitle>
          <DialogDescription>
            Contá el efectivo que tenés en el cajón y registralo. El
            sistema calcula la diferencia respecto del esperado.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          {/* Desglose */}
          {resumenQuery.isLoading && (
            <p className="text-xs text-muted-foreground">
              Cargando resumen…
            </p>
          )}
          {resumenQuery.error && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
            >
              {resumenQuery.error.message}
            </div>
          )}
          {resumen && <DesgloseCaja resumen={resumen} />}

          {/* Input efectivo contado */}
          <div className="space-y-1">
            <Label htmlFor="cerrar-caja-contado">Efectivo contado</Label>
            <Input
              id="cerrar-caja-contado"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={contadoStr}
              onChange={(e) => setContadoStr(e.target.value)}
              disabled={pending}
              autoFocus
              placeholder="0.00"
              aria-invalid={!!errors.efectivoContado}
            />
            {errors.efectivoContado && (
              <p role="alert" className="text-xs text-destructive">
                {errors.efectivoContado}
              </p>
            )}
          </div>

          {/* Preview de diferencia */}
          {diferenciaPreview !== null && resumen && (
            <DiferenciaPreview diferencia={diferenciaPreview} />
          )}

          {/* 0183: qué pasó con la diferencia */}
          {hayDiferencia && (
            <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              {esSobrante ? (
                <>
                  <p className="text-xs font-medium text-foreground">
                    Sobrante de {currencyFmt.format(diferenciaPreview)} — se
                    registra como <strong>otro ingreso</strong> y aparece como
                    «Otros ingresos (caja)» en el estado de resultados.
                  </p>
                  <div className="space-y-1.5">
                    <Label className="text-xs">¿Qué pasó con el sobrante?</Label>
                    <div className="flex flex-col gap-1.5">
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="radio"
                          name="dif-accion"
                          checked={difAccion === 'dejar_en_caja'}
                          onChange={() => setDifAccion('dejar_en_caja')}
                          disabled={pending}
                        />
                        Queda en caja (pasa a la próxima)
                      </label>
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="radio"
                          name="dif-accion"
                          checked={difAccion === 'retirado'}
                          onChange={() => setDifAccion('retirado')}
                          disabled={pending}
                        />
                        Se retiró o depositó
                      </label>
                    </div>
                    {errors.difAccion && (
                      <p role="alert" className="text-xs text-destructive">
                        {errors.difAccion}
                      </p>
                    )}
                  </div>
                  {difAccion === 'retirado' && (
                    <div className="space-y-1.5">
                      <Label htmlFor="dif-cuenta" className="text-xs">
                        Cuenta donde se depositó
                      </Label>
                      <select
                        id="dif-cuenta"
                        value={difCuentaId ?? ''}
                        onChange={(e) =>
                          setDifCuentaId(
                            e.target.value === '' ? null : Number(e.target.value),
                          )
                        }
                        disabled={pending}
                        className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="">Elegí cuenta…</option>
                        {cuentasNoCaja.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.nombre}
                          </option>
                        ))}
                      </select>
                      {errors.difCuenta && (
                        <p role="alert" className="text-xs text-destructive">
                          {errors.difCuenta}
                        </p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground">
                    Faltante de {currencyFmt.format(Math.abs(diferenciaPreview))}.
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="dif-cuenta-faltante" className="text-xs">
                      ¿A qué cuenta fue esa plata?{' '}
                      <span className="font-normal text-muted-foreground">
                        (opcional)
                      </span>
                    </Label>
                    <select
                      id="dif-cuenta-faltante"
                      value={difCuentaId ?? ''}
                      onChange={(e) =>
                        setDifCuentaId(
                          e.target.value === '' ? null : Number(e.target.value),
                        )
                      }
                      disabled={pending}
                      className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <option value="">
                        No sé / se perdió — descontar de caja
                      </option>
                      {cuentasNoCaja.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.nombre}
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-muted-foreground">
                      Si elegís una cuenta se registra una transferencia
                      caja → esa cuenta. Si no, se descuenta de la caja como
                      pérdida.
                    </p>
                  </div>
                </div>
              )}
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <Label htmlFor="dif-motivo" className="text-xs">
                    Motivo de la diferencia <span className="text-destructive">*</span>
                  </Label>
                  {esSobrante && (
                    <button
                      type="button"
                      onClick={() => setDifMotivo('Redondeo')}
                      disabled={pending}
                      className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      Usar «Redondeo»
                    </button>
                  )}
                </div>
                <Input
                  id="dif-motivo"
                  value={difMotivo}
                  onChange={(e) => setDifMotivo(e.target.value)}
                  disabled={pending}
                  maxLength={500}
                  placeholder="Ej: error de vuelto, billete trucho, retiro del dueño…"
                  aria-invalid={!!errors.difMotivo}
                />
                {errors.difMotivo && (
                  <p role="alert" className="text-xs text-destructive">
                    {errors.difMotivo}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* 0190: qué pasa con el efectivo contado (faltante, cuadrado y
              sobrante) — pasa a la próxima caja, se retira o se deposita. */}
          {hayContado && (
            <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              <div className="space-y-1.5">
                <Label className="text-xs">
                  ¿Qué hago con el efectivo contado de{' '}
                  <strong>{currencyFmt.format(contadoNum ?? 0)}</strong>?
                </Label>
                <div className="flex flex-col gap-1.5">
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="contado-accion"
                      checked={contadoAccion === 'pasa'}
                      onChange={() => setContadoAccion('pasa')}
                      disabled={pending}
                    />
                    Pasa a la próxima caja
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="contado-accion"
                      checked={contadoAccion === 'retiro'}
                      onChange={() => setContadoAccion('retiro')}
                      disabled={pending}
                    />
                    Se retira del club
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="contado-accion"
                      checked={contadoAccion === 'deposito'}
                      onChange={() => setContadoAccion('deposito')}
                      disabled={pending}
                    />
                    Se deposita a una cuenta
                  </label>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  {contadoAccion === 'retiro' &&
                    'Registra un retiro del club (resta del resultado y del saldo de la cuenta elegida).'}
                  {contadoAccion === 'deposito' &&
                    'Transfiere el efectivo de caja a la cuenta elegida.'}
                  {contadoAccion === 'pasa' &&
                    'Queda en el cajón para la próxima apertura.'}
                </p>
              </div>

              {saleEfectivo && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="contado-monto" className="text-xs">
                      Monto que{' '}
                      {contadoAccion === 'retiro' ? 'se retira' : 'se deposita'}{' '}
                      <span className="font-normal text-muted-foreground">
                        (opcional — si está vacío sale todo)
                      </span>
                    </Label>
                    <Input
                      id="contado-monto"
                      type="number"
                      min={0}
                      step="0.01"
                      value={contadoMontoStr}
                      onChange={(e) => setContadoMontoStr(e.target.value)}
                      disabled={pending}
                      placeholder={contadoNum !== null ? String(contadoNum) : ''}
                      aria-invalid={!!errors.contadoMonto}
                    />
                    {errors.contadoMonto && (
                      <p role="alert" className="text-xs text-destructive">
                        {errors.contadoMonto}
                      </p>
                    )}
                  </div>

                  {contadoAccion === 'deposito' && (
                    <div className="space-y-1.5">
                      <Label htmlFor="contado-cuenta" className="text-xs">
                        Cuenta destino{' '}
                        <span className="text-destructive">*</span>
                      </Label>
                      <select
                        id="contado-cuenta"
                        value={contadoCuentaId ?? ''}
                        onChange={(e) =>
                          setContadoCuentaId(
                            e.target.value === '' ? null : Number(e.target.value),
                          )
                        }
                        disabled={pending}
                        className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="">Elegí cuenta…</option>
                        {cuentasNoCaja.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.nombre}
                          </option>
                        ))}
                      </select>
                      {errors.contadoCuenta && (
                        <p role="alert" className="text-xs text-destructive">
                          {errors.contadoCuenta}
                        </p>
                      )}
                    </div>
                  )}

                  {contadoAccion === 'retiro' && (
                    <div className="space-y-1.5">
                      <Label htmlFor="retiro-cuenta" className="text-xs">
                        Cuenta de origen del retiro{' '}
                        <span className="font-normal text-muted-foreground">
                          (por defecto la caja)
                        </span>
                      </Label>
                      <select
                        id="retiro-cuenta"
                        value={retiroCuentaEffective ?? ''}
                        onChange={(e) =>
                          setRetiroCuentaId(
                            e.target.value === '' ? null : Number(e.target.value),
                          )
                        }
                        disabled={pending}
                        className="flex h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="">Caja (efectivo)</option>
                        {cuentasActivas.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.nombre}
                            {c.es_caja_fisica ? ' (caja)' : ''}
                          </option>
                        ))}
                      </select>
                      <p className="text-[11px] text-muted-foreground">
                        El retiro descuenta el saldo de la cuenta elegida en el
                        libro de cuentas.
                      </p>
                    </div>
                  )}
                </>
              )}

              <p className="rounded-md bg-background px-2.5 py-1.5 text-xs text-muted-foreground">
                Para la próxima apertura vas a tener{' '}
                <strong className="text-foreground tabular-nums">
                  {proximaApertura !== null
                    ? currencyFmt.format(proximaApertura)
                    : '—'}
                </strong>
                {contadoAccion === 'pasa'
                  ? ' en el cajón.'
                  : ` en el cajón${saleEfectivo ? ` (${currencyFmt.format(salidaEfectivo)} ${contadoAccion === 'retiro' ? 'retirado' : 'depositado'})` : ''}.`}
              </p>
            </div>
          )}

          {/* Observaciones */}
          <div className="space-y-1">
            <Label htmlFor="cerrar-caja-obs">Observaciones (opcional)</Label>
            <textarea
              id="cerrar-caja-obs"
              value={observaciones}
              onChange={(e) => setObservaciones(e.target.value)}
              disabled={pending}
              maxLength={2000}
              rows={2}
              placeholder="Notas del cierre, motivo del faltante/sobrante, etc."
              className="flex min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            />
            {errors.observaciones && (
              <p role="alert" className="text-xs text-destructive">
                {errors.observaciones}
              </p>
            )}
          </div>

          {errors.form && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 p-2 text-xs text-destructive"
            >
              {errors.form}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => handleOpenChange(false)}
              disabled={pending}
            >
              Cancelar
            </Button>
            <Button type="submit" disabled={pending || !resumen}>
              {pending ? 'Cerrando…' : 'Confirmar cierre'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DesgloseCaja({ resumen }: { resumen: ResumenCaja }) {
  return (
    <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3 text-sm">
      <RowAmount label="Apertura" amount={resumen.apertura} />
      <RowAmount
        label={`Cobros en efectivo (${resumen.count_cobros_efectivo})`}
        amount={resumen.entradas_cobros}
        sign="+"
      />
      {resumen.ajustes_positivos > 0 && (
        <RowAmount
          label="Ajustes (sobrantes)"
          amount={resumen.ajustes_positivos}
          sign="+"
        />
      )}
      {resumen.salidas > 0 && (
        <RowAmount label="Salidas" amount={resumen.salidas} sign="−" />
      )}
      <div className="my-2 border-t border-border" />
      <div className="flex items-center justify-between font-semibold text-foreground">
        <span>Efectivo esperado</span>
        <span className="tabular-nums">{currencyFmt.format(resumen.esperado)}</span>
      </div>
    </div>
  );
}

function RowAmount({
  label,
  amount,
  sign,
}: {
  label: string;
  amount: number;
  sign?: '+' | '−';
}) {
  return (
    <div className="flex items-center justify-between text-muted-foreground">
      <span>{label}</span>
      <span className="tabular-nums">
        {sign === '−' ? '−' : sign === '+' ? '+' : ''}
        {currencyFmt.format(Math.abs(amount))}
      </span>
    </div>
  );
}

function DiferenciaPreview({ diferencia }: { diferencia: number }) {
  const esCero = Math.abs(diferencia) < 0.005;
  const sobra = diferencia > 0;
  const label = esCero ? 'Cuadra' : sobra ? 'Sobra' : 'Falta';
  const color = esCero
    ? 'hsl(var(--estado-pagada))'
    : sobra
      ? 'hsl(var(--estado-senada))'
      : 'hsl(var(--destructive))';

  return (
    <div
      className="rounded-md border p-2 text-sm"
      style={{
        borderColor: color,
        backgroundColor: `${color.replace(/\)$/, ' / 0.1)')}`,
      }}
    >
      <div className="flex items-center justify-between">
        <span className="font-medium" style={{ color }}>
          Diferencia ({label})
        </span>
        <span className="font-semibold tabular-nums" style={{ color }}>
          {diferencia >= 0 ? '+' : '−'}
          {currencyFmt.format(Math.abs(diferencia))}
        </span>
      </div>
    </div>
  );
}
