import { useMemo, useState } from 'react';

/**
 * Paginación client-side para tablas. Uso:
 *
 *   const pag = useClientPagination(items, 25);
 *   // render: pag.pageItems.map(...)
 *   // footer: <DataPagination pagination={pag} />
 *
 * La página se clampea sola si la lista se achica (filtros, refetch).
 */
export interface ClientPagination<T> {
  page: number;
  setPage: (page: number) => void;
  pageSize: number;
  setPageSize: (size: number) => void;
  totalPages: number;
  totalItems: number;
  /** Índice 1-based del primer/último ítem visible (0 si vacío). */
  start: number;
  end: number;
  pageItems: T[];
}

export function useClientPagination<T>(
  items: readonly T[] | undefined,
  initialPageSize = 25,
): ClientPagination<T> {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialPageSize);

  const list = useMemo(() => items ?? [], [items]);
  const totalItems = list.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const currentPage = Math.min(page, totalPages);

  const pageItems = useMemo(
    () => list.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [list, currentPage, pageSize],
  );

  return {
    page: currentPage,
    setPage,
    pageSize,
    setPageSize: (size: number) => {
      setPageSizeState(size);
      setPage(1);
    },
    totalPages,
    totalItems,
    start: totalItems === 0 ? 0 : (currentPage - 1) * pageSize + 1,
    end: Math.min(currentPage * pageSize, totalItems),
    pageItems,
  };
}
