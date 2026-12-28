import { useMemo, useState } from 'react';
import {
  Calendar,
  Clock,
  Loader2,
  Medal,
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
import { useCanchas } from '@/features/configuracion/hooks/useCanchas';
import { cn } from '@/lib/utils';
import { formatearFechaAmigable } from '@/features/reservas/utils/fechaUtils';
import type {
  Cancha,
  Torneo,
  TorneoInscripto,
  TorneoPartido,
  TorneoSet,
} from '@/types/database';
import {
  useCargarResultado,
  useGenerarCruces,
  useGenerarMataMata,
  useProgramarPartido,
} from './hooks/useTorneos';

import { categoriaLabel, categoriaRank } from './categorias';

// ============================================================================
// Vista de cruces: bracket por eliminación o lista round robin + posiciones
// ============================================================================

export function CrucesView({
  torneo,
  inscriptos,
  partidos,
  canEdit,
}: {
  torneo: Torneo;
  inscriptos: TorneoInscripto[];
  partidos: TorneoPartido[];
  canEdit: boolean;
}) {
  const generarCruces = useGenerarCruces();
  const generarMm = useGenerarMataMata();
  const [error, setError] = useState<string | null>(null);

  const esRoundRobin = torneo.formato !== 'eliminacion';
  const grupoPartidos = useMemo(
    () => partidos.filter((p) => p.fase === 'grupo').sort((a, b) => a.numero - b.numero),
    [partidos],
  );
  const elimPartidos = useMemo(
    () => partidos.filter((p) => p.fase === 'eliminacion'),
    [partidos],
  );

  // Partidos agrupados por cuadro/categoría (una llave o tabla por cat).
  const grupos = useMemo(() => {
    const cats = [...new Set(partidos.map((p) => p.categoria ?? 'general'))];
    return cats
      .sort((a, b) => categoriaRank(a) - categoriaRank(b) || a.localeCompare(b))
      .map((cat) => ({
        cat,
        grupo: grupoPartidos.filter((p) => (p.categoria ?? 'general') === cat),
        elim: elimPartidos.filter((p) => (p.categoria ?? 'general') === cat),
      }));
  }, [partidos, grupoPartidos, elimPartidos]);

  const hayJugados = partidos.some((p) => p.estado === 'jugado');
  const todosGrupoJugados =
    grupoPartidos.length > 0 && grupoPartidos.every((p) => p.estado === 'jugado');
  const yaTieneMm = elimPartidos.length > 0;

  async function handleGenerar() {
    setError(null);
    try {
      await generarCruces.mutateAsync({ p_torneo_id: torneo.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron generar los cruces.');
    }
  }

  async function handleGenerarMm() {
    setError(null);
    try {
      await generarMm.mutateAsync({ p_torneo_id: torneo.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo generar el mata-mata.');
    }
  }

  return (
    <div className="space-y-5">
      {/* Barra de acciones */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm text-muted-foreground">
          {partidos.length === 0
            ? `Hay ${inscriptos.length} inscriptos listos para el sorteo.`
            : `${partidos.length} cruces generados${hayJugados ? ' · ya hay resultados' : ''}.`}
        </div>
        <div className="flex gap-2">
          {canEdit && (
            <>
              {partidos.length === 0 || !hayJugados ? (
                <Button
                  type="button"
                  onClick={() => void handleGenerar()}
                  disabled={generarCruces.isPending || inscriptos.length < 2}
                >
                  {generarCruces.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  <Trophy className="mr-1.5 h-4 w-4" />
                  {partidos.length === 0 ? 'Generar cruces' : 'Regenerar cruces'}
                </Button>
              ) : null}
              {torneo.formato === 'round_robin_mata_mata' &&
                !yaTieneMm &&
                grupoPartidos.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleGenerarMm()}
                    disabled={generarMm.isPending || !todosGrupoJugados}
                    title={
                      todosGrupoJugados
                        ? 'Genera semifinales y final con los 4 mejores del grupo'
                        : 'Primero cargá todos los resultados del grupo'
                    }
                  >
                    {generarMm.isPending && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                    Generar mata-mata (top 4)
                  </Button>
                )}
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-md bg-destructive/10 border border-destructive/20 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

      {inscriptos.length < 2 && partidos.length === 0 && (
        <div className="rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground">
          Se necesitan al menos 2 inscriptos para generar los cruces.
        </div>
      )}

      {partidos.length === 0 && inscriptos.length >= 2 && (
        <div className="rounded-lg border border-dashed border-border/70 p-8 text-center">
          <Trophy className="mx-auto h-8 w-8 text-amber-500/60 mb-2" />
          <p className="text-sm font-medium text-foreground">Los cruces todavía no se generaron</p>
          <p className="text-xs text-muted-foreground mt-1">
            El sorteo ordena por categoría y arma la llave automáticamente.
          </p>
        </div>
      )}

      {/* Un cuadro por categoría */}
      {grupos.map(({ cat, grupo, elim }) => (
        <section key={cat} className="space-y-4">
          {grupos.length > 1 && (
            <h3 className="text-sm font-semibold flex items-center gap-1.5 border-b border-border/50 pb-1.5">
              <Medal className="h-4 w-4 text-amber-500" />
              {categoriaLabel(cat)}
            </h3>
          )}

          {/* Round robin: tabla de posiciones + partidos del grupo */}
          {esRoundRobin && grupo.length > 0 && (
            <>
              <TablaPosiciones
                inscriptos={inscriptos}
                partidos={grupo}
              />
              <ListaPartidosGrupo
                torneo={torneo}
                inscriptos={inscriptos}
                partidos={grupo}
                canEdit={canEdit}
              />
            </>
          )}

          {/* Eliminación (torneo eliminacion o mata-mata de rr+mm) */}
          {elim.length > 0 && (
            <>
              {torneo.formato === 'round_robin_mata_mata' && (
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Mata-mata
                </h4>
              )}
              <BracketEliminacion
                torneo={torneo}
                inscriptos={inscriptos}
                partidos={elim}
                canEdit={canEdit}
              />
            </>
          )}
        </section>
      ))}
    </div>
  );
}

// ============================================================================
// Helpers de resolución de participantes
// ============================================================================

function nombreInscripto(i: TorneoInscripto | undefined): string {
  if (!i) return 'Por definir';
  return i.nombre2 ? `${i.nombre} / ${i.nombre2}` : i.nombre;
}

/** Id de inscripto efectivo de un slot (directo o ganador del feeder). */
function slotInscriptoId(
  p: TorneoPartido,
  side: 'a' | 'b',
  partMap: Map<number, TorneoPartido>,
): number | null {
  const directo = side === 'a' ? p.inscripto_a_id : p.inscripto_b_id;
  if (directo != null) return directo;
  const feederId = side === 'a' ? p.partido_a_id : p.partido_b_id;
  if (feederId == null) return null;
  return partMap.get(feederId)?.ganador_inscripto_id ?? null;
}

function useTorneoContext(inscriptos: TorneoInscripto[], partidos: TorneoPartido[]) {
  return useMemo(() => {
    const inscMap = new Map(inscriptos.map((i) => [i.id, i]));
    const partMap = new Map(partidos.map((p) => [p.id, p]));
    const nombreDe = (inscId: number | null): string =>
      inscId == null ? 'Por definir' : nombreInscripto(inscMap.get(inscId));
    const slotNombre = (p: TorneoPartido, side: 'a' | 'b'): string =>
      nombreDe(slotInscriptoId(p, side, partMap));
    const esBye = (p: TorneoPartido, side: 'a' | 'b'): boolean =>
      (side === 'a' ? p.inscripto_a_id : p.inscripto_b_id) == null &&
      (side === 'a' ? p.partido_a_id : p.partido_b_id) == null;
    return { inscMap, partMap, nombreDe, slotNombre, esBye };
  }, [inscriptos, partidos]);
}

// ============================================================================
// Bracket por eliminación
// ============================================================================

function BracketEliminacion({
  torneo,
  inscriptos,
  partidos,
  canEdit,
}: {
  torneo: Torneo;
  inscriptos: TorneoInscripto[];
  partidos: TorneoPartido[];
  canEdit: boolean;
}) {
  const ctx = useTorneoContext(inscriptos, partidos);

  // Rondas ordenadas y etiqueta (Final / Semifinal / Cuartos / Octavos / Ronda N)
  const rondas = useMemo(() => {
    const nums = [...new Set(partidos.map((p) => p.ronda))].sort((a, b) => a - b);
    const total = nums.length;
    const labelFor = (r: number): string => {
      const idxFromEnd = total - nums.indexOf(r);
      if (idxFromEnd === 1) return 'Final';
      if (idxFromEnd === 2) return 'Semifinal';
      if (idxFromEnd === 3) return 'Cuartos de final';
      if (idxFromEnd === 4) return 'Octavos de final';
      return `Ronda ${r}`;
    };
    return nums.map((r) => ({
      ronda: r,
      label: labelFor(r),
      partidos: partidos
        .filter((p) => p.ronda === r)
        .sort((a, b) => a.numero - b.numero),
    }));
  }, [partidos]);

  return (
    <div className="overflow-x-auto pb-2">
      <div className="flex gap-4 min-w-max">
        {rondas.map(({ ronda, label, partidos: ps }) => (
          <div key={ronda} className="w-56 shrink-0 space-y-2">
            <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground text-center">
              {label}
            </h4>
            <div className="space-y-2">
              {ps.map((p) => (
                <MatchCard
                  key={p.id}
                  torneo={torneo}
                  partido={p}
                  slotA={ctx.slotNombre(p, 'a')}
                  slotB={ctx.slotNombre(p, 'b')}
                  slotAId={slotInscriptoId(p, 'a', ctx.partMap)}
                  slotBId={slotInscriptoId(p, 'b', ctx.partMap)}
                  byeA={ctx.esBye(p, 'a')}
                  byeB={ctx.esBye(p, 'b')}
                  ganadorId={p.ganador_inscripto_id}
                  canEdit={canEdit}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ============================================================================
// Lista de partidos de grupo (round robin) + tabla de posiciones
// ============================================================================

function ListaPartidosGrupo({
  torneo,
  inscriptos,
  partidos,
  canEdit,
}: {
  torneo: Torneo;
  inscriptos: TorneoInscripto[];
  partidos: TorneoPartido[];
  canEdit: boolean;
}) {
  const ctx = useTorneoContext(inscriptos, partidos);
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Partidos del grupo</h3>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {partidos.map((p) => (
          <MatchCard
            key={p.id}
            torneo={torneo}
            partido={p}
            slotA={ctx.slotNombre(p, 'a')}
            slotB={ctx.slotNombre(p, 'b')}
            slotAId={slotInscriptoId(p, 'a', ctx.partMap)}
            slotBId={slotInscriptoId(p, 'b', ctx.partMap)}
            byeA={false}
            byeB={false}
            ganadorId={p.ganador_inscripto_id}
            canEdit={canEdit}
          />
        ))}
      </div>
    </div>
  );
}

interface Posicion {
  inscripto_id: number;
  nombre: string;
  jugados: number;
  ganados: number;
  sets_g: number;
  sets_p: number;
}

function TablaPosiciones({
  inscriptos,
  partidos,
}: {
  inscriptos: TorneoInscripto[];
  partidos: TorneoPartido[];
}) {
  const ctx = useTorneoContext(inscriptos, partidos);
  const posiciones = useMemo<Posicion[]>(() => {
    const map = new Map<number, Posicion>();
    for (const p of partidos) {
      if (p.estado !== 'jugado') continue;
      for (const [inscId, esLadoA] of [
        [p.inscripto_a_id, true],
        [p.inscripto_b_id, false],
      ] as const) {
        if (inscId == null) continue;
        if (!map.has(inscId)) {
          map.set(inscId, {
            inscripto_id: inscId,
            nombre: ctx.nombreDe(inscId),
            jugados: 0, ganados: 0, sets_g: 0, sets_p: 0,
          });
        }
        const row = map.get(inscId)!;
        row.jugados += 1;
        if (p.ganador_inscripto_id === inscId) row.ganados += 1;
        if (p.sets) {
          for (const s of p.sets) {
            const gamesPro = esLadoA ? s.a : s.b;
            const gamesContra = esLadoA ? s.b : s.a;
            if (gamesPro > gamesContra) row.sets_g += 1;
            else if (gamesContra > gamesPro) row.sets_p += 1;
          }
        }
      }
    }
    return [...map.values()].sort(
      (x, y) =>
        y.ganados - x.ganados ||
        y.sets_g - y.sets_p - (x.sets_g - x.sets_p) ||
        x.nombre.localeCompare(y.nombre),
    );
  }, [partidos, ctx]);

  if (posiciones.length === 0) return null;

  return (
    <div className="rounded-lg border border-border/60 bg-card overflow-hidden">
      <div className="px-3 py-2 border-b border-border/60 bg-muted/30">
        <h3 className="text-sm font-semibold">Posiciones</h3>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[11px] uppercase tracking-wide text-muted-foreground border-b border-border/50">
            <th className="px-3 py-1.5 text-left font-semibold">#</th>
            <th className="px-3 py-1.5 text-left font-semibold">Jugador / Pareja</th>
            <th className="px-3 py-1.5 text-center font-semibold">Jugados</th>
            <th className="px-3 py-1.5 text-center font-semibold">Ganados</th>
            <th className="px-3 py-1.5 text-center font-semibold">Sets</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/40">
          {posiciones.map((p, idx) => (
            <tr key={p.inscripto_id} className={idx < 4 ? 'bg-amber-500/5' : ''}>
              <td className="px-3 py-1.5 font-bold text-muted-foreground">{idx + 1}</td>
              <td className="px-3 py-1.5 font-medium">{p.nombre}</td>
              <td className="px-3 py-1.5 text-center tabular-nums">{p.jugados}</td>
              <td className="px-3 py-1.5 text-center tabular-nums font-semibold">{p.ganados}</td>
              <td className="px-3 py-1.5 text-center tabular-nums text-muted-foreground">
                {p.sets_g} - {p.sets_p}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ============================================================================
// Card de partido + diálogos de programar/resultado
// ============================================================================

function MatchCard({
  torneo,
  partido,
  slotA,
  slotB,
  slotAId,
  slotBId,
  byeA,
  byeB,
  ganadorId,
  canEdit,
}: {
  torneo: Torneo;
  partido: TorneoPartido;
  slotA: string;
  slotB: string;
  slotAId: number | null;
  slotBId: number | null;
  byeA: boolean;
  byeB: boolean;
  ganadorId: number | null;
  canEdit: boolean;
}) {
  const [dialog, setDialog] = useState<'programar' | 'resultado' | null>(null);
  const jugado = partido.estado === 'jugado';

  // Lado ganador: 'a' | 'b' | null (los slots ya vienen resueltos, feeders
  // incluidos — la propagación copia el ganador a inscripto_X_id).
  const ganadorEsA = ganadorId != null && ganadorId === slotAId;
  const ganadorEsB = ganadorId != null && ganadorId === slotBId;

  return (
    <div
      className={cn(
        'rounded-lg border bg-card p-2.5 space-y-1.5',
        jugado ? 'border-emerald-500/30' : 'border-border/60',
        partido.es_final && 'ring-1 ring-amber-500/40',
      )}
    >
      {/* Fecha/hora/cancha si está programado */}
      {partido.fecha && (
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
          <Calendar className="h-3 w-3" />
          <span>{formatearFechaAmigable(partido.fecha)}</span>
          {partido.hora_inicio && (
            <>
              <Clock className="h-3 w-3 ml-1" />
              <span>{partido.hora_inicio.substring(0, 5)}–{partido.hora_fin?.substring(0, 5)}</span>
            </>
          )}
        </div>
      )}

      <div className="space-y-0.5 text-xs">
        <div className={cn('flex items-center justify-between gap-1', ganadorEsA && 'font-semibold')}>
          <span className={cn('truncate', ganadorEsA && 'text-emerald-600')}>
            {slotA}
            {byeA && <span className="text-muted-foreground"> (bye)</span>}
          </span>
          {ganadorEsA && <span className="text-emerald-600 font-bold shrink-0">✓</span>}
        </div>
        <div className={cn('flex items-center justify-between gap-1', ganadorEsB && 'font-semibold')}>
          <span className={cn('truncate', ganadorEsB ? 'text-emerald-600' : 'text-muted-foreground')}>
            {slotB}
            {byeB && <span className="text-muted-foreground/70"> (bye)</span>}
          </span>
          {ganadorEsB && <span className="text-emerald-600 font-bold shrink-0">✓</span>}
        </div>
      </div>

      {/* Sets */}
      {jugado && partido.sets && partido.sets.length > 0 && (
        <div className="flex gap-1 pt-0.5">
          {partido.sets.map((s, i) => (
            <span
              key={i}
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px] font-bold tabular-nums',
                s.a > s.b ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                : s.b > s.a ? 'bg-muted text-muted-foreground'
                : 'bg-muted text-muted-foreground',
              )}
            >
              {s.a}–{s.b}
            </span>
          ))}
        </div>
      )}
      {jugado && !partido.sets && (
        <p className="text-[10px] italic text-muted-foreground">Walkover / sin sets</p>
      )}

      {canEdit && !jugado && (
        <div className="flex gap-1 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 flex-1 text-[10px] px-1"
            onClick={() => setDialog('programar')}
          >
            {partido.fecha ? 'Reprogramar' : 'Programar'}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-6 flex-1 text-[10px] px-1"
            onClick={() => setDialog('resultado')}
            disabled={slotA === 'Por definir' && slotB === 'Por definir'}
          >
            Resultado
          </Button>
        </div>
      )}

      {dialog === 'programar' && (
        <ProgramarDialog
          torneoId={torneo.id}
          partido={partido}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'resultado' && (
        <ResultadoDialog
          torneoId={torneo.id}
          partido={partido}
          slotA={slotA}
          slotB={slotB}
          slotAId={slotAId}
          slotBId={slotBId}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

// ============================================================================
// Diálogo: programar partido en cancha/fecha/horario
// ============================================================================

function ProgramarDialog({
  torneoId,
  partido,
  onClose,
}: {
  torneoId: number;
  partido: TorneoPartido;
  onClose: () => void;
}) {
  const { data: canchas = [] } = useCanchas();
  const programar = useProgramarPartido();
  const [canchaId, setCanchaId] = useState<number | ''>(partido.cancha_id ?? '');
  const [fecha, setFecha] = useState(partido.fecha ?? '');
  const [horaInicio, setHoraInicio] = useState((partido.hora_inicio ?? '').substring(0, 5));
  const [horaFin, setHoraFin] = useState((partido.hora_fin ?? '').substring(0, 5));
  const [error, setError] = useState<string | null>(null);

  const canchasActivas = canchas.filter((c: Cancha) => c.activa);

  async function handleGuardar() {
    setError(null);
    if (!canchaId || !fecha || !horaInicio || !horaFin) {
      setError('Completá cancha, fecha y horario.');
      return;
    }
    try {
      await programar.mutateAsync({
        torneo_id: torneoId,
        p_partido_id: partido.id,
        p_cancha_id: Number(canchaId),
        p_fecha: fecha,
        p_hora_inicio: `${horaInicio}:00`,
        p_hora_fin: `${horaFin}:00`,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo programar.');
    }
  }

  async function handleDesprogramar() {
    try {
      await programar.mutateAsync({
        torneo_id: torneoId,
        p_partido_id: partido.id,
        p_cancha_id: null,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo desprogramar.');
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Programar partido</DialogTitle>
          <DialogDescription>
            Elegí cancha, fecha y horario. Se valida que no pise reservas existentes.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>Cancha</Label>
            <select
              className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm"
              value={canchaId}
              onChange={(e) => setCanchaId(e.target.value ? Number(e.target.value) : '')}
            >
              <option value="">Seleccionar…</option>
              {canchasActivas.map((c) => (
                <option key={c.id} value={c.id}>{c.nombre}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label>Fecha</Label>
              <Input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} className="h-8 text-sm" />
            </div>
            <div className="space-y-1">
              <Label>Desde</Label>
              <Input type="time" value={horaInicio} onChange={(e) => setHoraInicio(e.target.value)} className="h-8 text-sm" />
            </div>
            <div className="space-y-1">
              <Label>Hasta</Label>
              <Input type="time" value={horaFin} onChange={(e) => setHoraFin(e.target.value)} className="h-8 text-sm" />
            </div>
          </div>
          {error && (
            <div className="rounded-md bg-destructive/10 border border-destructive/20 p-2 text-xs text-destructive">
              {error}
            </div>
          )}
          <div className="flex justify-between gap-2">
            {partido.fecha ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => void handleDesprogramar()}>
                Quitar horario
              </Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancelar</Button>
              <Button type="button" size="sm" onClick={() => void handleGuardar()} disabled={programar.isPending}>
                {programar.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
                Guardar
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// Diálogo: cargar resultado (sets o walkover)
// ============================================================================

function ResultadoDialog({
  torneoId,
  partido,
  slotA,
  slotB,
  slotAId,
  slotBId,
  onClose,
}: {
  torneoId: number;
  partido: TorneoPartido;
  slotA: string;
  slotB: string;
  slotAId: number | null;
  slotBId: number | null;
  onClose: () => void;
}) {
  const cargar = useCargarResultado();
  const [sets, setSets] = useState<[string, string][]>([
    ['', ''], ['', ''], ['', ''],
  ]);
  const [walkover, setWalkover] = useState(false);
  const [ganadorSide, setGanadorSide] = useState<'a' | 'b' | null>(null);
  const [error, setError] = useState<string | null>(null);

  function setSetGame(setIdx: number, side: 0 | 1, val: string) {
    setSets((prev) => {
      const next = [...prev] as [string, string][];
      const current = next[setIdx] ?? (['', ''] as [string, string]);
      const updated: [string, string] = [current[0], current[1]];
      updated[side] = val;
      next[setIdx] = updated;
      return next;
    });
  }

  async function handleGuardar() {
    setError(null);
    try {
      if (walkover) {
        if (!ganadorSide) {
          setError('Elegí qué lado gana por walkover.');
          return;
        }
        const ganadorId = ganadorSide === 'a' ? slotAId : slotBId;
        if (ganadorId == null) {
          setError('Ese lado todavía no tiene participante definido.');
          return;
        }
        await cargar.mutateAsync({
          torneo_id: torneoId,
          p_partido_id: partido.id,
          p_walkover: true,
          p_ganador_inscripto_id: ganadorId,
        });
      } else {
        const setsLlenos = sets
          .map(([a, b]) => ({ a: a.trim(), b: b.trim() }))
          .filter((s) => s.a !== '' || s.b !== '');
        if (setsLlenos.length === 0) {
          setError('Cargá al menos un set o marcá walkover.');
          return;
        }
        if (setsLlenos.some((s) => s.a === '' || s.b === '')) {
          setError('Completá games de A y B en cada set cargado.');
          return;
        }
        const setsJson: TorneoSet[] = setsLlenos.map((s) => ({
          a: parseInt(s.a, 10),
          b: parseInt(s.b, 10),
        }));
        if (setsJson.some((s) => isNaN(s.a) || isNaN(s.b) || s.a < 0 || s.b < 0)) {
          setError('Los games deben ser números válidos.');
          return;
        }
        await cargar.mutateAsync({
          torneo_id: torneoId,
          p_partido_id: partido.id,
          p_sets: setsJson,
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar el resultado.');
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Cargar resultado</DialogTitle>
          <DialogDescription>
            {slotA} vs {slotB}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {!walkover ? (
            <div className="space-y-1.5">
              {sets.map(([a, b], i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="w-10 text-[11px] font-semibold text-muted-foreground">Set {i + 1}</span>
                  <Input
                    type="number" min={0} inputMode="numeric"
                    placeholder={slotA.split(' /')[0]?.slice(0, 8) ?? 'A'}
                    value={a}
                    onChange={(e) => setSetGame(i, 0, e.target.value)}
                    className="h-8 w-16 text-center text-sm"
                  />
                  <span className="text-muted-foreground">–</span>
                  <Input
                    type="number" min={0} inputMode="numeric"
                    placeholder={slotB.split(' /')[0]?.slice(0, 8) ?? 'B'}
                    value={b}
                    onChange={(e) => setSetGame(i, 1, e.target.value)}
                    className="h-8 w-16 text-center text-sm"
                  />
                </div>
              ))}
              <p className="text-[10px] text-muted-foreground">
                Dejá vacío el set que no se jugó. El ganador se deduce de los sets.
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">¿Quién gana?</p>
              <div className="grid grid-cols-2 gap-2">
                {(['a', 'b'] as const).map((side) => (
                  <button
                    key={side}
                    type="button"
                    onClick={() => setGanadorSide(side)}
                    className={cn(
                      'rounded-md border px-2 py-2 text-xs font-medium truncate',
                      ganadorSide === side
                        ? 'border-emerald-500 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                        : 'border-border/60 text-muted-foreground',
                    )}
                  >
                    {side === 'a' ? slotA : slotB}
                  </button>
                ))}
              </div>
            </div>
          )}

          <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={walkover}
              onChange={(e) => setWalkover(e.target.checked)}
              className="rounded border-border"
            />
            Es walkover (no se jugaron sets)
          </label>

          {error && (
            <div className="rounded-md bg-destructive/10 border border-destructive/20 p-2 text-xs text-destructive">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>Cancelar</Button>
            <Button type="button" size="sm" onClick={() => void handleGuardar()} disabled={cargar.isPending}>
              {cargar.isPending && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
              Confirmar resultado
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

