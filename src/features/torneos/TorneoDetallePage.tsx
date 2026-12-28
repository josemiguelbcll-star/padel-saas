import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Copy,
  Loader2,
  Trophy,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useSession } from '@/features/auth';
import { getPermiso } from '@/lib/permisos';
import { cn } from '@/lib/utils';
import { useJugadoresSearch } from '@/features/reservas/hooks/useJugadores';
import type {
  CategoriaJugador,
  EstadoTorneo,
  Jugador,
  Torneo,
  TorneoInscripto,
} from '@/types/database';
import {
  useAgregarInscripto,
  useBajaInscripto,
  useTorneo,
  useUpdateTorneo,
} from './hooks/useTorneos';
import { CATEGORIAS, CATEGORIA_LABEL, peorCategoria } from './categorias';
import { CrucesView } from './CrucesView';

const ESTADO_LABEL: Record<EstadoTorneo, string> = {
  borrador: 'Borrador',
  inscripciones: 'Inscripciones abiertas',
  cruces_listos: 'Cruces listos',
  en_curso: 'En curso',
  finalizado: 'Finalizado',
  cancelado: 'Cancelado',
};

export function TorneoDetallePage() {
  const { id } = useParams<{ id: string }>();
  const torneoId = id ? Number(id) : undefined;
  const { user } = useSession();
  const canEdit = getPermiso(user, 'torneos', 'editar');
  const { data, isLoading, error } = useTorneo(torneoId);
  const updateTorneo = useUpdateTorneo();
  const [tab, setTab] = useState<'inscripciones' | 'cruces'>('inscripciones');
  const [copiado, setCopiado] = useState(false);

  const inscriptosActivos = useMemo(
    () => (data?.inscriptos ?? []).filter((i) => i.estado === 'inscripto'),
    [data?.inscriptos],
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> Cargando torneo…
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="rounded-md bg-destructive/10 border border-destructive/20 p-4 text-sm text-destructive">
        {error?.message ?? 'No se encontró el torneo.'}
      </div>
    );
  }

  const t = data.torneo;
  const linkPublico = `${window.location.origin}/torneo/${t.token_publico}`;

  async function copiarLink() {
    try {
      await navigator.clipboard.writeText(linkPublico);
      setCopiado(true);
      setTimeout(() => setCopiado(false), 2000);
    } catch {
      window.prompt('Link público del torneo:', linkPublico);
    }
  }

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="space-y-3">
        <Link
          to="/app/torneos"
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Volver a torneos
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground flex items-center gap-2">
              <Trophy className="h-6 w-6 text-amber-500" />
              {t.nombre}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t.descripcion || 'Sin descripción'}
              {t.fecha_inicio && ` · ${t.fecha_inicio} → ${t.fecha_fin ?? t.fecha_inicio}`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {canEdit && t.estado !== 'finalizado' && t.estado !== 'cancelado' && (
              <select
                className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
                value={t.estado}
                onChange={(e) =>
                  void updateTorneo.mutateAsync({
                    id: t.id,
                    changes: { estado: e.target.value as EstadoTorneo },
                  })
                }
                title="Estado del torneo"
              >
                {(['borrador', 'inscripciones', 'cruces_listos', 'en_curso', 'finalizado', 'cancelado'] as EstadoTorneo[])
                  .filter((s) => s !== 'cancelado' || t.estado === 'cancelado')
                  .map((s) => (
                    <option key={s} value={s}>{ESTADO_LABEL[s]}</option>
                  ))}
              </select>
            )}
            <Button type="button" variant="outline" size="sm" onClick={() => void copiarLink()}>
              <Copy className="mr-1.5 h-3.5 w-3.5" />
              {copiado ? 'Copiado' : 'Link público'}
            </Button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 border-b border-border/60">
          {(
            [
              ['inscripciones', `Inscripciones (${inscriptosActivos.length})`],
              ['cruces', `Cruces y partidos (${data.partidos.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={cn(
                'px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors',
                tab === key
                  ? 'border-amber-500 text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'inscripciones' ? (
        <InscripcionesTab
          torneo={t}
          inscriptos={inscriptosActivos}
          canEdit={canEdit}
          torneoId={t.id}
        />
      ) : (
        <CrucesView
          torneo={t}
          inscriptos={inscriptosActivos}
          partidos={data.partidos}
          canEdit={canEdit}
        />
      )}
    </div>
  );
}

// ============================================================================
// Tab inscripciones
// ============================================================================

function InscripcionesTab({
  torneo,
  inscriptos,
  canEdit,
  torneoId,
}: {
  torneo: Torneo;
  inscriptos: TorneoInscripto[];
  canEdit: boolean;
  torneoId: number;
}) {
  const baja = useBajaInscripto();

  // Agrupar inscriptos por categoría del torneo. Si el torneo no define
  // categorías, todo va en un único grupo 'general' (la categoría de
  // ficha sólo se usa para el seeding del sorteo).
  const grupos = useMemo(() => {
    const conCategorias = torneo.categorias.length > 0;
    const keys: string[] = conCategorias ? [...torneo.categorias] : ['general'];
    for (const i of inscriptos) {
      const k = conCategorias ? (i.categoria ?? 'general') : 'general';
      if (!keys.includes(k)) keys.push(k);
    }
    return keys
      .map((k) => ({
        key: k,
        lista: inscriptos.filter((i) =>
          conCategorias ? (i.categoria ?? 'general') === k : true,
        ),
      }))
      .filter((g) => g.lista.length > 0);
  }, [inscriptos, torneo.categorias]);

  const admiteInscripciones =
    torneo.estado === 'borrador' || torneo.estado === 'inscripciones';

  return (
    <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
      <div className="space-y-2">
        <h3 className="text-sm font-semibold flex items-center gap-1.5">
          <Users className="h-4 w-4 text-muted-foreground" />
          Inscripto{inscriptos.length !== 1 ? 's' : ''} ({inscriptos.length})
        </h3>
        {inscriptos.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground">
            Todavía no hay inscriptos. Agregá jugadores desde la ficha del club o con nombre libre.
          </div>
        ) : (
          grupos.map(({ key, lista }) => (
            <div key={key} className="space-y-1.5">
              {torneo.categorias.length > 0 && (
                <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {CATEGORIA_LABEL[key] ? `${CATEGORIA_LABEL[key]} categoría` : key === 'general' ? 'Sin categoría' : key}
                  <span className="ml-1.5 font-normal normal-case">({lista.length})</span>
                </h4>
              )}
              <ul className="divide-y divide-border/50 rounded-lg border border-border/60 bg-card">
                {lista.map((i, idx) => (
                  <li key={i.id} className="flex items-center justify-between gap-3 px-3 py-2">
                    <div className="min-w-0 flex items-baseline gap-2">
                      <span className="text-[11px] font-bold text-muted-foreground w-5 shrink-0">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-foreground truncate block">
                          {i.nombre}
                          {i.nombre2 && <span className="text-muted-foreground"> / {i.nombre2}</span>}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {i.categoria ? `${CATEGORIA_LABEL[i.categoria] ?? i.categoria} categoría` : 'Sin categoría'}
                          {i.telefono ? ` · ${i.telefono}` : ''}
                          {i.jugador_id == null && i.jugador2_id == null ? ' · sin ficha' : ''}
                        </span>
                      </div>
                    </div>
                    {canEdit && admiteInscripciones && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive shrink-0"
                        title="Dar de baja"
                        onClick={() => {
                          if (window.confirm(`¿Dar de baja a ${i.nombre}?`)) {
                            void baja.mutateAsync({ torneo_id: torneoId, inscripto_id: i.id });
                          }
                        }}
                      >
                        <UserMinus className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>

      {canEdit && admiteInscripciones && (
        <AgregarInscriptoForm torneo={torneo} torneoId={torneoId} />
      )}
      {canEdit && !admiteInscripciones && (
        <div className="rounded-lg border border-dashed border-border/60 p-4 text-center text-xs text-muted-foreground h-fit">
          Las inscripciones están cerradas (estado: {ESTADO_LABEL[torneo.estado]}).
        </div>
      )}
    </div>
  );
}

function AgregarInscriptoForm({
  torneo,
  torneoId,
}: {
  torneo: Torneo;
  torneoId: number;
}) {
  const agregar = useAgregarInscripto();

  const permiteDobles = torneo.modo_parejas !== 'individual';
  const permiteIndividual = torneo.modo_parejas !== 'dobles';
  // Categorías habilitadas en el torneo ([] = todas).
  const categoriasTorneo = torneo.categorias;

  const [esPareja, setEsPareja] = useState(!permiteIndividual);
  const [j1, setJ1] = useState<Jugador | null>(null);
  const [j2, setJ2] = useState<Jugador | null>(null);
  const [nombreLibre, setNombreLibre] = useState('');
  const [nombre2Libre, setNombre2Libre] = useState('');
  const [telefono, setTelefono] = useState('');
  // '' = automático (peor categoría de la ficha / la que asigne el admin).
  const [categoria, setCategoria] = useState<CategoriaJugador | ''>('');
  const [error, setError] = useState<string | null>(null);

  // Automático: la PEOR categoría entre los jugadores con ficha
  // (convención de dobles: la pareja juega en la más baja).
  const autoCategoria = useMemo<CategoriaJugador | null>(
    () => peorCategoria(j1?.categoria ?? null, esPareja ? (j2?.categoria ?? null) : null),
    [j1, j2, esPareja],
  );

  const categoriaEfectiva = (categoria || autoCategoria || '') as CategoriaJugador | '';
  const opcionesCategoria =
    categoriasTorneo.length > 0
      ? CATEGORIAS.filter((c) => categoriasTorneo.includes(c.value))
      : CATEGORIAS;

  function reset() {
    setJ1(null); setJ2(null);
    setNombreLibre(''); setNombre2Libre(''); setTelefono('');
    setCategoria(''); setError(null);
  }

  async function handleAgregar() {
    setError(null);
    const tieneFicha1 = j1 != null;
    const tieneFicha2 = j2 != null;
    const nombre1 = tieneFicha1 ? null : nombreLibre.trim();
    const nombre2 = tieneFicha2 ? null : (esPareja ? nombre2Libre.trim() : null);

    if (esPareja) {
      if (!tieneFicha1 && !nombre1) { setError('Indicá el nombre del jugador 1.'); return; }
      if (!tieneFicha2 && !nombre2) { setError('Indicá el nombre del jugador 2.'); return; }
    } else {
      if (!tieneFicha1 && !nombre1) { setError('Indicá el nombre del jugador.'); return; }
    }

    try {
      await agregar.mutateAsync({
        torneo_id: torneoId,
        jugador_id: j1?.id ?? null,
        jugador2_id: esPareja ? (j2?.id ?? null) : null,
        nombre_libre: nombre1 ?? undefined,
        nombre2_libre: esPareja ? (nombre2 ?? undefined) : undefined,
        telefono: telefono.trim() || null,
        categoria: (categoriaEfectiva || null) as CategoriaJugador | null,
      });
      reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo inscribir.');
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-border/60 bg-card p-4 h-fit">
      <h3 className="text-sm font-semibold flex items-center gap-1.5">
        <UserPlus className="h-4 w-4 text-amber-500" />
        Agregar inscripción
      </h3>

      {permiteIndividual && permiteDobles && (
        <div className="flex gap-1 rounded-md bg-muted/50 p-1">
          {(['individual', 'pareja'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setEsPareja(m === 'pareja')}
              className={cn(
                'flex-1 rounded px-2 py-1 text-xs font-medium transition-colors',
                (m === 'pareja') === esPareja
                  ? 'bg-background shadow-sm text-foreground'
                  : 'text-muted-foreground',
              )}
            >
              {m === 'pareja' ? 'Pareja' : 'Individual'}
            </button>
          ))}
        </div>
      )}

      <div className="space-y-3">
        <JugadorPicker
          label={esPareja ? 'Jugador 1' : 'Jugador'}
          value={j1}
          onChange={setJ1}
          onClearNombre={() => setNombreLibre('')}
        />
        {!j1 && (
          <Input
            value={nombreLibre}
            onChange={(e) => setNombreLibre(e.target.value)}
            placeholder="O nombre sin ficha"
            className="h-8 text-sm"
          />
        )}

        {esPareja && (
          <>
            <JugadorPicker
              label="Jugador 2"
              value={j2}
              onChange={setJ2}
              excludeId={j1?.id}
            />
            {!j2 && (
              <Input
                value={nombre2Libre}
                onChange={(e) => setNombre2Libre(e.target.value)}
                placeholder="O nombre sin ficha"
                className="h-8 text-sm"
              />
            )}
          </>
        )}

        <Input
          value={telefono}
          onChange={(e) => setTelefono(e.target.value)}
          placeholder="Teléfono (opcional)"
          className="h-8 text-sm"
        />

        <div className="space-y-1">
          <Label className="text-xs">Categoría</Label>
          <select
            className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm"
            value={categoriaEfectiva}
            onChange={(e) => setCategoria(e.target.value as CategoriaJugador | '')}
          >
            <option value="">
              {autoCategoria
                ? `Automático: ${CATEGORIA_LABEL[autoCategoria]} categoría`
                : categoriasTorneo.length > 0 ? 'Elegir categoría…' : 'Sin categoría'}
            </option>
            {opcionesCategoria.map((c) => (
              <option key={c.value} value={c.value}>{c.label} categoría</option>
            ))}
          </select>
          {categoriasTorneo.length > 0 && (
            <p className="text-[10px] text-muted-foreground">
              El torneo tiene {categoriasTorneo.length === 1 ? 'la categoría' : 'las categorías'}{' '}
              {categoriasTorneo.map((c) => CATEGORIA_LABEL[c] ?? c).join(', ')} — cada una genera su llave.
            </p>
          )}
        </div>

        {error && (
          <div className="rounded-md bg-destructive/10 border border-destructive/20 p-2 text-xs text-destructive">
            {error}
          </div>
        )}

        <Button
          type="button"
          className="w-full"
          onClick={() => void handleAgregar()}
          disabled={agregar.isPending}
        >
          {agregar.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <UserPlus className="mr-1.5 h-4 w-4" />}
          Inscribir
        </Button>
      </div>
    </div>
  );
}

/** Buscador de jugador con autocomplete (misma query que reservas). */
function JugadorPicker({
  label,
  value,
  onChange,
  excludeId,
  onClearNombre,
}: {
  label: string;
  value: Jugador | null;
  onChange: (j: Jugador | null) => void;
  excludeId?: number;
  onClearNombre?: () => void;
}) {
  const [query, setQuery] = useState('');
  const { data: results = [] } = useJugadoresSearch(query);
  const filtered = useMemo(
    () => results.filter((r) => r.id !== excludeId),
    [results, excludeId],
  );

  if (value) {
    return (
      <div className="flex items-center justify-between rounded-md border border-emerald-500/40 bg-emerald-500/5 px-2.5 py-1.5">
        <div className="min-w-0">
          <p className="text-[10px] uppercase tracking-wide text-emerald-600 font-semibold">{label}</p>
          <p className="text-sm font-medium text-foreground truncate">{value.nombre}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0"
          onClick={() => { onChange(null); onClearNombre?.(); }}
        >
          ✕
        </Button>
      </div>
    );
  }

  return (
    <div className="relative space-y-1">
      <Label className="text-xs">{label}</Label>
      <Input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Buscar en la ficha del club…"
        className="h-8 text-sm"
      />
      {query.trim().length >= 2 && filtered.length > 0 && (
        <ul className="absolute z-10 mt-1 max-h-44 w-full overflow-y-auto rounded-md border border-border/70 bg-popover shadow-md">
          {filtered.map((j) => (
            <li key={j.id}>
              <button
                type="button"
                className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-sm hover:bg-muted/60"
                onClick={() => { onChange(j); setQuery(''); }}
              >
                <span className="truncate">{j.nombre}</span>
                <span className="text-[10px] text-muted-foreground shrink-0 ml-2">
                  {j.categoria ? `${CATEGORIA_LABEL[j.categoria] ?? j.categoria}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
