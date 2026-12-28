import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ClientPagination } from './useClientPagination';

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;

/** Números de página visibles: ventana alrededor de la actual + primera/última. */
function pageWindow(page: number, total: number): (number | '…')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages = new Set<number>([1, total, page - 1, page, page + 1]);
  const sorted = [...pages].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
  const out: (number | '…')[] = [];
  let prev = 0;
  for (const p of sorted) {
    if (p - prev > 1) out.push('…');
    out.push(p);
    prev = p;
  }
  return out;
}

export function DataPagination({
  pagination,
  className,
  showPageSize = true,
}: {
  pagination: ClientPagination<unknown>;
  className?: string;
  showPageSize?: boolean;
}) {
  const { page, setPage, pageSize, setPageSize, totalPages, totalItems, start, end } =
    pagination;

  if (totalItems === 0) return null;

  const btn =
    'inline-flex h-7 min-w-7 items-center justify-center rounded-md border border-border/60 px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:opacity-40 disabled:pointer-events-none';

  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground',
        className,
      )}
    >
      <span>
        Mostrando <strong className="text-foreground tabular-nums">{start}–{end}</strong> de{' '}
        <strong className="text-foreground tabular-nums">{totalItems}</strong>
      </span>

      <div className="flex items-center gap-1.5">
        {showPageSize && (
          <select
            value={pageSize}
            onChange={(e) => setPageSize(Number(e.target.value))}
            className="h-7 rounded-md border border-border/60 bg-background px-1.5 text-xs text-muted-foreground"
            aria-label="Filas por página"
          >
            {PAGE_SIZE_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}/pág
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          className={btn}
          onClick={() => setPage(page - 1)}
          disabled={page <= 1}
          aria-label="Página anterior"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>

        {pageWindow(page, totalPages).map((p, idx) =>
          p === '…' ? (
            <span key={`e${idx}`} className="px-1 text-muted-foreground/60">
              …
            </span>
          ) : (
            <button
              key={p}
              type="button"
              onClick={() => setPage(p)}
              className={cn(
                btn,
                p === page && 'border-primary bg-primary/10 text-primary font-semibold',
              )}
            >
              {p}
            </button>
          ),
        )}

        <button
          type="button"
          className={btn}
          onClick={() => setPage(page + 1)}
          disabled={page >= totalPages}
          aria-label="Página siguiente"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
