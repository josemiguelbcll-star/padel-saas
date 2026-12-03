import { useState } from 'react';
import { HandCoins, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { NuevoRetiroDialog } from './NuevoRetiroDialog';
import {
  useAnularRetiro,
  useRetiros,
  type RetiroConDetalles,
} from './hooks/useRetiros';

const currencyFmt = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const fechaFmt = new Intl.DateTimeFormat('es-AR', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

/**
 * Sección "Retiros" en Finanzas: lista los retiros registrados y permite
 * anularlos (lógico — activo=false: deja de restar en el EERR y devuelve
 * el saldo a la cuenta de origen en el libro mayor).
 */
export function RetirosSection() {
  const { user } = useSession();
  const canEdit =
    getPermiso(user, 'finanzas', 'editar') || user?.rol === 'admin';
  const { data: retiros, isLoading, error } = useRetiros();
  const anular = useAnularRetiro();
  const [nuevoOpen, setNuevoOpen] = useState(false);
  const [aAnular, setAAnular] = useState<RetiroConDetalles | null>(null);
  const [errorAnular, setErrorAnular] = useState<string | null>(null);

  const activos = (retiros ?? []).filter((r) => r.activo);
  const totalMes = activos
    .filter((r) => r.fecha.startsWith(new Date().toISOString().slice(0, 7)))
    .reduce((s, r) => s + Number(r.monto), 0);

  async function confirmarAnular() {
    if (!aAnular) return;
    setErrorAnular(null);
    try {
      await anular.mutateAsync(aAnular.id);
      setAAnular(null);
    } catch (err) {
      setErrorAnular(
        err instanceof Error ? err.message : 'No pudimos anular el retiro.',
      );
    }
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <HandCoins className="h-4 w-4" />
            Retiros
          </h2>
          <p className="text-xs text-muted-foreground">
            {activos.length} retiro{activos.length === 1 ? '' : 's'} activo
            {activos.length === 1 ? '' : 's'} · {currencyFmt.format(totalMes)} en el mes.
            Restan del saldo de la cuenta y del Resultado final del club.
          </p>
        </div>
        {canEdit && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setNuevoOpen(true)}
            className="gap-1.5"
          >
            <Plus className="h-4 w-4" />
            Nuevo retiro
          </Button>
        )}
      </div>

      {isLoading ? (
        <p className="text-sm text-muted-foreground">Cargando…</p>
      ) : error ? (
        <p role="alert" className="text-sm text-destructive">
          No pudimos cargar los retiros: {error.message}
        </p>
      ) : activos.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border py-8 text-center">
          <p className="text-sm text-muted-foreground">
            Todavía no hay retiros registrados.
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {activos.map((r) => (
            <li
              key={r.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-sm"
            >
              <div>
                <span className="font-medium">{r.motivo}</span>
                <span className="ml-2 text-xs text-muted-foreground">
                  {fechaFmt.format(new Date(`${r.fecha}T12:00:00`))}
                  {r.cuenta_nombre ? ` · ${r.cuenta_nombre}` : ''}
                  {r.usuario_nombre ? ` · ${r.usuario_nombre}` : ''}
                </span>
                {r.observaciones && (
                  <p className="text-xs italic text-muted-foreground">
                    {r.observaciones}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <span className="font-semibold tabular-nums">
                  {currencyFmt.format(Number(r.monto))}
                </span>
                {canEdit && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-destructive"
                    onClick={() => setAAnular(r)}
                    aria-label={`Anular retiro ${r.motivo}`}
                    title="Anular"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </li>
          ))}
          <li className="flex items-center justify-between rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm font-semibold">
            <span className="text-xs uppercase tracking-wider text-muted-foreground">
              Total
            </span>
            <span className="tabular-nums">
              {currencyFmt.format(
                activos.reduce((s, r) => s + Number(r.monto), 0),
              )}
            </span>
          </li>
        </ul>
      )}

      <NuevoRetiroDialog open={nuevoOpen} onOpenChange={setNuevoOpen} />

      <Dialog
        open={aAnular !== null}
        onOpenChange={(open) => {
          if (!open && !anular.isPending) setAAnular(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Anular retiro</DialogTitle>
            <DialogDescription>
              ¿Anular el retiro de {aAnular ? currencyFmt.format(Number(aAnular.monto)) : ''}{' '}
              ({aAnular?.motivo})? Deja de restar del resultado y devuelve el
              monto al saldo de la cuenta de origen. La anulación es lógica —
              el registro queda en el historial.
            </DialogDescription>
          </DialogHeader>
          {errorAnular && (
            <p role="alert" className="text-sm text-destructive">
              {errorAnular}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setAAnular(null)}
              disabled={anular.isPending}
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void confirmarAnular()}
              disabled={anular.isPending}
            >
              {anular.isPending ? 'Anulando…' : 'Anular'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
