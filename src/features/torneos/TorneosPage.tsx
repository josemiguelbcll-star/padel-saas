import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Calendar,
  Copy,
  Link2,
  Loader2,
  Plus,
  Trash2,
  Trophy,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { supabase } from '@/lib/supabase';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { cn } from '@/lib/utils';
import type {
  CategoriaJugador,
  EstadoTorneo,
  FormatoTorneo,
  ModoParejasTorneo,
  Torneo,
} from '@/types/database';
import {
  useCrearTorneo,
  useEliminarTorneo,
  useTorneos,
  type TorneoInput,
} from './hooks/useTorneos';
import { CATEGORIAS } from './categorias';

const FORMATO_LABEL: Record<FormatoTorneo, string> = {
  eliminacion: 'Eliminación directa',
  round_robin: 'Todos vs todos',
  round_robin_mata_mata: 'Grupos + mata-mata',
};

const ESTADO_LABEL: Record<EstadoTorneo, string> = {
  borrador: 'Borrador',
  inscripciones: 'Inscripciones',
  cruces_listos: 'Cruces listos',
  en_curso: 'En curso',
  finalizado: 'Finalizado',
  cancelado: 'Cancelado',
};

const ESTADO_COLOR: Record<EstadoTorneo, string> = {
  borrador: 'bg-muted text-muted-foreground',
  inscripciones: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-400',
  cruces_listos: 'bg-violet-100 text-violet-800 dark:bg-violet-900/30 dark:text-violet-400',
  en_curso: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-400',
  finalizado: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-400',
  cancelado: 'bg-destructive/10 text-destructive',
};

export function TorneosPage() {
  const { user, club } = useSession();
  const navigate = useNavigate();
  const canEdit = getPermiso(user, 'torneos', 'editar');
  const { data: torneos = [], isLoading, error } = useTorneos();
  const eliminar = useEliminarTorneo();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [copiadoId, setCopiadoId] = useState<number | null>(null);

  // Conteo de inscriptos activos por torneo.
  const [inscriptosCount, setInscriptosCount] = useState<Record<number, number>>({});
  useMemo(() => {
    if (!club?.id || torneos.length === 0) return;
    void supabase
      .from('torneo_inscriptos')
      .select('torneo_id')
      .eq('club_id', club.id)
      .eq('estado', 'inscripto')
      .then(({ data }) => {
        const counts: Record<number, number> = {};
        for (const row of data ?? []) {
          counts[row.torneo_id] = (counts[row.torneo_id] ?? 0) + 1;
        }
        setInscriptosCount(counts);
      });
  }, [club?.id, torneos]);

  const linkPublico = (t: Torneo) =>
    `${window.location.origin}/torneo/${t.token_publico}`;

  async function copiarLink(t: Torneo) {
    try {
      await navigator.clipboard.writeText(linkPublico(t));
      setCopiadoId(t.id);
      setTimeout(() => setCopiadoId(null), 2000);
    } catch {
      window.prompt('Copiá el link público:', linkPublico(t));
    }
  }

  async function handleDelete(t: Torneo) {
    if (!window.confirm(`¿Eliminar el torneo "${t.nombre}"? Se borran inscriptos y cruces.`)) return;
    try {
      await eliminar.mutateAsync(t.id);
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'No se pudo eliminar.');
    }
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground flex items-center gap-2">
            <Trophy className="h-6 w-6 text-amber-500" />
            Torneos
          </h1>
          <p className="text-sm text-muted-foreground">
            Inscripciones, generación de cruces, programación y resultados.
          </p>
        </div>
        {canEdit && (
          <Button type="button" onClick={() => setDialogOpen(true)} className="shrink-0">
            <Plus className="mr-1.5 h-4 w-4" />
            Nuevo torneo
          </Button>
        )}
      </header>

      {error && (
        <div className="rounded-md bg-destructive/10 border border-destructive/20 p-3 text-sm text-destructive">
          {error.message}
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> Cargando torneos…
        </div>
      ) : torneos.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/70 bg-card/50 p-10 text-center">
          <Trophy className="mx-auto h-8 w-8 text-muted-foreground/50 mb-2" />
          <p className="text-sm font-medium text-foreground">Todavía no hay torneos</p>
          <p className="text-xs text-muted-foreground mt-1">
            Creá el primero para empezar a cargar inscriptos y generar los cruces.
          </p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {torneos.map((t) => (
            <div
              key={t.id}
              className="rounded-lg border border-border/70 bg-card p-4 shadow-sm space-y-3 cursor-pointer hover:border-primary/40 transition-colors"
              onClick={() => navigate(`/app/torneos/${t.id}`)}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="font-semibold text-foreground truncate">{t.nombre}</h3>
                  <p className="text-[11px] text-muted-foreground">
                    {FORMATO_LABEL[t.formato]}
                    {t.modo_parejas !== 'individual' && ' · parejas'}
                    {t.categorias.length > 0 &&
                      ` · ${t.categorias.length} ${t.categorias.length === 1 ? 'categoría' : 'categorías'}`}
                  </p>
                </div>
                <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold', ESTADO_COLOR[t.estado])}>
                  {ESTADO_LABEL[t.estado]}
                </span>
              </div>

              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                {(t.fecha_inicio || t.fecha_fin) && (
                  <span className="inline-flex items-center gap-1">
                    <Calendar className="h-3 w-3" />
                    {t.fecha_inicio ?? '…'} → {t.fecha_fin ?? '…'}
                  </span>
                )}
                <span className="font-medium text-foreground">
                  {inscriptosCount[t.id] ?? 0} inscriptos
                </span>
              </div>

              <div className="flex items-center gap-1.5 pt-1" onClick={(e) => e.stopPropagation()}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-[11px] flex-1"
                  onClick={() => void copiarLink(t)}
                  title="Copiar link público del torneo"
                >
                  {copiadoId === t.id ? (
                    <Copy className="mr-1 h-3 w-3 text-emerald-500" />
                  ) : (
                    <Link2 className="mr-1 h-3 w-3" />
                  )}
                  {copiadoId === t.id ? 'Copiado' : 'Link público'}
                </Button>
                {canEdit && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                    onClick={() => void handleDelete(t)}
                    title="Eliminar torneo"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <NuevoTorneoDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}

// ============================================================================
// Dialog de alta de torneo
// ============================================================================

function NuevoTorneoDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const crear = useCrearTorneo();
  const [nombre, setNombre] = useState('');
  const [descripcion, setDescripcion] = useState('');
  const [formato, setFormato] = useState<FormatoTorneo>('eliminacion');
  const [modoParejas, setModoParejas] = useState<ModoParejasTorneo>('ambos');
  const [categorias, setCategorias] = useState<CategoriaJugador[]>([]);
  const [fechaInicio, setFechaInicio] = useState('');
  const [fechaFin, setFechaFin] = useState('');
  const [premio, setPremio] = useState('');
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setNombre('');
    setDescripcion('');
    setFormato('eliminacion');
    setModoParejas('ambos');
    setCategorias([]);
    setFechaInicio('');
    setFechaFin('');
    setPremio('');
    setError(null);
  }

  async function handleSubmit() {
    setError(null);
    if (!nombre.trim()) {
      setError('Ingresá el nombre del torneo.');
      return;
    }
    const input: TorneoInput = {
      nombre: nombre.trim(),
      descripcion: descripcion.trim() || null,
      formato,
      modo_parejas: modoParejas,
      categorias,
      fecha_inicio: fechaInicio || null,
      fecha_fin: fechaFin || null,
      premio_texto: premio.trim() || null,
    };
    try {
      await crear.mutateAsync(input);
      reset();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo crear el torneo.');
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Trophy className="h-5 w-5 text-amber-500" /> Nuevo torneo
          </DialogTitle>
          <DialogDescription>
            Configurá el formato y las inscripciones. Los cruces se generan después.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="torneo-nombre">Nombre *</Label>
            <Input
              id="torneo-nombre"
              value={nombre}
              onChange={(e) => setNombre(e.target.value)}
              placeholder="Ej. Torneo de Invierno — 3ra categoría"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="torneo-desc">Descripción (opcional)</Label>
            <Input
              id="torneo-desc"
              value={descripcion}
              onChange={(e) => setDescripcion(e.target.value)}
              placeholder="Ej. Inscripción con seña en recepción"
            />
          </div>

          <div className="space-y-1.5">
            <Label>Formato</Label>
            <div className="grid grid-cols-3 gap-2">
              {(Object.keys(FORMATO_LABEL) as FormatoTorneo[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFormato(f)}
                  className={cn(
                    'rounded-md border px-2 py-2 text-xs font-medium transition-colors',
                    formato === f
                      ? 'border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                      : 'border-border/60 text-muted-foreground hover:bg-muted/40',
                  )}
                >
                  {FORMATO_LABEL[f]}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Modalidad</Label>
              <select
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                value={modoParejas}
                onChange={(e) => setModoParejas(e.target.value as ModoParejasTorneo)}
              >
                <option value="individual">Individual</option>
                <option value="dobles">Solo dobles</option>
                <option value="ambos">Individual y dobles</option>
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Categorías</Label>
            <div className="flex flex-wrap gap-1.5">
              {CATEGORIAS.map((c) => {
                const activa = categorias.includes(c.value);
                return (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() =>
                      setCategorias((prev) =>
                        activa
                          ? prev.filter((x) => x !== c.value)
                          : [...prev, c.value],
                      )
                    }
                    className={cn(
                      'rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
                      activa
                        ? 'border-amber-500 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                        : 'border-border/60 text-muted-foreground hover:bg-muted/40',
                    )}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] text-muted-foreground">
              {categorias.length === 0
                ? 'Sin selección: un solo cuadro con todos los inscriptos.'
                : `Se genera una llave por categoría: ${categorias.map((c) => CATEGORIAS.find((x) => x.value === c)?.label ?? c).join(', ')}.`}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="torneo-fini">Fecha inicio</Label>
              <Input id="torneo-fini" type="date" value={fechaInicio} onChange={(e) => setFechaInicio(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="torneo-ffin">Fecha fin</Label>
              <Input id="torneo-ffin" type="date" value={fechaFin} onChange={(e) => setFechaFin(e.target.value)} />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="torneo-premio">Premio (opcional)</Label>
            <Input
              id="torneo-premio"
              value={premio}
              onChange={(e) => setPremio(e.target.value)}
              placeholder="Ej. $50.000 + trofeo"
            />
          </div>

          {error && (
            <div className="rounded-md bg-destructive/10 border border-destructive/20 p-2.5 text-xs text-destructive">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancelar
            </Button>
            <Button type="button" onClick={() => void handleSubmit()} disabled={crear.isPending}>
              {crear.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
              Crear torneo
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
