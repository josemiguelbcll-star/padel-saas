import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { Calendar, Clock, Loader2, MapPin, Medal, Trophy } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { getLogoClubUrl } from '@/lib/clubBrand';
import { cn } from '@/lib/utils';
import { formatearFechaAmigable } from '@/features/reservas/utils/fechaUtils';
import { categoriaLabel, categoriaRank } from '@/features/torneos/categorias';
import type { TorneoPublico, TorneoSet } from '@/types/database';

const ESTADO_LABEL: Record<string, string> = {
  borrador: 'Próximamente',
  inscripciones: 'Inscripciones abiertas',
  cruces_listos: 'Cruces publicados',
  en_curso: 'En curso',
  finalizado: 'Finalizado',
  cancelado: 'Cancelado',
};

/**
 * Vista pública del torneo — sin login. Los datos salen de
 * fn_torneo_publico(token) que es SECURITY DEFINER y sólo expone lo
 * necesario para seguir la llave (nombres, cruces, sets, posiciones).
 */
export function TorneoPublicoPage() {
  const { token } = useParams<{ token: string }>();

  const { data, isLoading, error } = useQuery<TorneoPublico | null, Error>({
    queryKey: ['torneo-publico', token],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('fn_torneo_publico', {
        p_token: token,
      });
      if (error) throw new Error(error.message);
      return (data ?? null) as TorneoPublico | null;
    },
    enabled: !!token,
    staleTime: 30_000,
    refetchInterval: 60_000, // resultados en vivo cada minuto
  });

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error || !data?.torneo) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="max-w-sm rounded-lg border border-border/70 bg-card p-6 text-center">
          <Trophy className="mx-auto h-8 w-8 text-muted-foreground/50 mb-2" />
          <h1 className="font-semibold text-foreground">Torneo no encontrado</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            El link puede estar mal copiado o el torneo fue eliminado.
          </p>
        </div>
      </div>
    );
  }

  const t = data.torneo;
  const club = t.club;
  const logoUrl = getLogoClubUrl(club?.logo_path ?? null);
  const esRoundRobin = t.formato !== 'eliminacion';
  const lugar = [club?.direccion, club?.ciudad, club?.provincia]
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join(' · ');

  // Cuadros por categoría presentes en los partidos.
  const categorias = [...new Set(data.partidos.map((p) => p.categoria ?? 'general'))]
    .sort((a, b) => categoriaRank(a) - categoriaRank(b) || a.localeCompare(b));

  // Finales jugadas por categoría (podio).
  const finales = data.partidos.filter((p) => p.es_final && p.estado === 'jugado');

  return (
    <div className="min-h-screen bg-muted/30">
      {/* Header con branding del club */}
      <header className="border-b border-border/60 bg-card">
        <div className="mx-auto max-w-3xl px-4 py-5">
          <div className="flex items-center gap-3">
            {logoUrl ? (
              <img
                src={logoUrl}
                alt={club?.nombre ?? 'Club'}
                className="h-12 w-12 rounded-xl object-cover border border-border/60"
              />
            ) : (
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-amber-500/15">
                <Trophy className="h-6 w-6 text-amber-500" />
              </div>
            )}
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-widest text-amber-600">
                {club?.nombre ?? 'Torneo'}
              </p>
              {lugar && (
                <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                  <MapPin className="h-3 w-3 shrink-0" />
                  <span className="truncate">{lugar}</span>
                </p>
              )}
            </div>
          </div>

          <h1 className="mt-3 text-2xl font-bold text-foreground">{t.nombre}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span className="inline-flex items-center rounded-full bg-amber-500/10 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
              {ESTADO_LABEL[t.estado] ?? t.estado}
            </span>
            {(t.fecha_inicio || t.fecha_fin) && (
              <span className="inline-flex items-center gap-1">
                <Calendar className="h-3.5 w-3.5" />
                {t.fecha_inicio ?? '…'} → {t.fecha_fin ?? '…'}
              </span>
            )}
            <span>{data.inscriptos.length} inscriptos</span>
            {t.categorias.length > 0 && (
              <span>{t.categorias.length} {t.categorias.length === 1 ? 'categoría' : 'categorías'}</span>
            )}
          </div>
          {t.premio_texto && (
            <p className="mt-2 text-sm font-medium text-foreground">
              🏆 {t.premio_texto}
            </p>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-6 px-4 py-6">
        {/* Podio: un campeón por categoría con final jugada */}
        {finales.length > 0 && (
          <section className="space-y-2">
            {finales.map((f) => (
              <Podio
                key={f.id}
                final={f}
                inscriptos={data.inscriptos}
                categoria={f.categoria}
              />
            ))}
          </section>
        )}

        {data.partidos.length === 0 && (
          <div className="rounded-lg border border-dashed border-border/70 bg-card p-8 text-center">
            <Trophy className="mx-auto h-8 w-8 text-muted-foreground/40 mb-2" />
            <p className="text-sm text-muted-foreground">
              Las llaves todavía no se publicaron. Volvé a entrar más tarde.
            </p>
          </div>
        )}

        {/* Un cuadro por categoría */}
        {categorias.map((cat) => {
          const partidosCat = data.partidos.filter(
            (p) => (p.categoria ?? 'general') === cat,
          );
          const grupo = partidosCat.filter((p) => p.fase === 'grupo');
          const elim = partidosCat.filter((p) => p.fase === 'eliminacion');
          const posicionesCat = data.posiciones.filter(
            (p) => (p.categoria ?? 'general') === cat,
          );

          return (
            <section key={cat} className="space-y-4">
              {categorias.length > 1 && (
                <h2 className="text-sm font-semibold flex items-center gap-1.5 border-b border-border/50 pb-1.5">
                  <Medal className="h-4 w-4 text-amber-500" />
                  {categoriaLabel(cat)}
                </h2>
              )}

              {esRoundRobin && posicionesCat.length > 0 && (
                <TablaPosiciones posiciones={posicionesCat} />
              )}

              {esRoundRobin && grupo.length > 0 && (
                <div className="grid gap-2 sm:grid-cols-2">
                  {grupo.map((p) => (
                    <PartidoCardPublico key={p.id} p={p} />
                  ))}
                </div>
              )}

              {elim.length > 0 && <BracketPublico partidos={elim} />}
            </section>
          );
        })}

        <p className="pb-6 text-center text-[11px] text-muted-foreground">
          Resultados en vivo · {club?.nombre}
          {lugar ? ` · ${lugar}` : ''}
        </p>
      </main>
    </div>
  );
}

// ============================================================================
// Componentes públicos
// ============================================================================

function Podio({
  final,
  inscriptos,
  categoria,
}: {
  final: TorneoPublico['partidos'][number];
  inscriptos: TorneoPublico['inscriptos'];
  categoria: string;
}) {
  const nombreDe = (id: number | null) =>
    inscriptos.find((i) => i.id === id)?.nombre ?? '—';
  const campeon = final.ganador_id;
  const finalista =
    final.a_id != null && final.a_id !== campeon ? final.a_id
    : final.b_id != null && final.b_id !== campeon ? final.b_id
    : null;

  return (
    <div className="rounded-xl border border-amber-500/30 bg-gradient-to-br from-amber-500/10 to-transparent p-5 text-center">
      <Medal className="mx-auto h-8 w-8 text-amber-500" />
      <p className="mt-1 text-xs font-semibold uppercase tracking-widest text-amber-600">
        {categoriaLabel(categoria)} · Campeón
      </p>
      <p className="mt-1 text-xl font-bold text-foreground">{nombreDe(campeon)}</p>
      {finalista != null && (
        <p className="mt-1 text-sm text-muted-foreground">
          Subcampeón: <span className="font-medium">{nombreDe(finalista)}</span>
        </p>
      )}
      {final.sets && final.sets.length > 0 && (
        <div className="mt-2 flex justify-center gap-1">
          {final.sets.map((s: TorneoSet, i: number) => (
            <span key={i} className="rounded bg-card px-2 py-0.5 text-xs font-bold tabular-nums border border-border/50">
              {s.a}–{s.b}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function TablaPosiciones({ posiciones }: { posiciones: TorneoPublico['posiciones'] }) {
  return (
    <div className="rounded-lg border border-border/60 bg-card overflow-hidden">
      <div className="px-3 py-2 border-b border-border/60 bg-muted/30">
        <h2 className="text-sm font-semibold">Posiciones</h2>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[11px] uppercase tracking-wide text-muted-foreground border-b border-border/50">
            <th className="px-3 py-1.5 text-left font-semibold">#</th>
            <th className="px-3 py-1.5 text-left font-semibold">Jugador / Pareja</th>
            <th className="px-3 py-1.5 text-center font-semibold">Pts</th>
            <th className="px-3 py-1.5 text-center font-semibold">Sets</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border/40">
          {posiciones.map((p, idx) => (
            <tr key={p.inscripto_id} className={cn(idx < 4 && 'bg-amber-500/5')}>
              <td className="px-3 py-1.5 font-bold text-muted-foreground">{idx + 1}</td>
              <td className="px-3 py-1.5 font-medium">{p.nombre}</td>
              <td className="px-3 py-1.5 text-center tabular-nums font-semibold">{p.ganados}</td>
              <td className="px-3 py-1.5 text-center tabular-nums text-muted-foreground">
                {p.sets_ganados} - {p.sets_perdidos}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PartidoCardPublico({ p }: { p: TorneoPublico['partidos'][number] }) {
  const jugado = p.estado === 'jugado';
  const ganaA = jugado && p.ganador_side === 'a';
  const ganaB = jugado && p.ganador_side === 'b';
  return (
    <div className={cn('rounded-lg border bg-card p-3 space-y-1.5', jugado ? 'border-emerald-500/30' : 'border-border/60')}>
      {(p.fecha || p.hora_inicio) && (
        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
          {p.fecha && (
            <>
              <Calendar className="h-3 w-3" />
              <span>{formatearFechaAmigable(p.fecha)}</span>
            </>
          )}
          {p.hora_inicio && (
            <>
              <Clock className="h-3 w-3 ml-1" />
              <span>{p.hora_inicio.substring(0, 5)}{p.hora_fin ? `–${p.hora_fin.substring(0, 5)}` : ''}</span>
            </>
          )}
          {p.cancha && <span className="ml-auto font-medium">{p.cancha}</span>}
        </div>
      )}
      <div className="space-y-0.5 text-sm">
        <div className={cn('flex items-center justify-between gap-2', ganaA && 'font-semibold')}>
          <span className={cn('truncate', ganaA && 'text-emerald-600')}>
            {p.a ?? 'Por definir'}
          </span>
          {ganaA && <span className="text-emerald-600 font-bold shrink-0">✓</span>}
        </div>
        <div className={cn('flex items-center justify-between gap-2', ganaB && 'font-semibold')}>
          <span className={cn('truncate', ganaB ? 'text-emerald-600' : 'text-muted-foreground')}>
            {p.b ?? 'Por definir'}
          </span>
          {ganaB && <span className="text-emerald-600 font-bold shrink-0">✓</span>}
        </div>
      </div>
      {jugado && p.sets && p.sets.length > 0 && (
        <div className="flex gap-1 pt-1">
          {p.sets.map((s: TorneoSet, i: number) => (
            <span
              key={i}
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px] font-bold tabular-nums',
                s.a > s.b ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400' : 'bg-muted text-muted-foreground',
              )}
            >
              {s.a}–{s.b}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function BracketPublico({ partidos }: { partidos: TorneoPublico['partidos'] }) {
  const rondas = useMemo(() => {
    const nums = [...new Set(partidos.map((p) => p.ronda))].sort((a, b) => a - b);
    const total = nums.length;
    return nums.map((r) => {
      const idxFromEnd = total - nums.indexOf(r);
      const label =
        idxFromEnd === 1 ? 'Final'
        : idxFromEnd === 2 ? 'Semifinal'
        : idxFromEnd === 3 ? 'Cuartos'
        : idxFromEnd === 4 ? 'Octavos'
        : `Ronda ${r}`;
      return {
        ronda: r,
        label,
        partidos: partidos.filter((p) => p.ronda === r).sort((a, b) => a.numero - b.numero),
      };
    });
  }, [partidos]);

  return (
    <div className="overflow-x-auto pb-2">
      <div className="flex gap-3 min-w-max">
        {rondas.map(({ ronda, label, partidos: ps }) => (
          <div key={ronda} className="w-52 shrink-0 space-y-2">
            <h4 className="text-center text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {label}
            </h4>
            <div className="space-y-2">
              {ps.map((p) => (
                <PartidoCardPublico key={p.id} p={p} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
