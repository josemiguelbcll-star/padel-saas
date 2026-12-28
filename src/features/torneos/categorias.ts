import type { CategoriaJugador } from '@/types/database';

/** Escala de categorías del club (1ra = mejor ... 8va = peor). */
export const CATEGORIAS: { value: CategoriaJugador; label: string }[] = [
  { value: 'primera', label: '1ra' },
  { value: 'segunda', label: '2da' },
  { value: 'tercera', label: '3ra' },
  { value: 'cuarta', label: '4ta' },
  { value: 'quinta', label: '5ta' },
  { value: 'sexta', label: '6ta' },
  { value: 'septima', label: '7ma' },
  { value: 'octava', label: '8va' },
];

export const CATEGORIA_LABEL: Record<string, string> = Object.fromEntries(
  CATEGORIAS.map((c) => [c.value, c.label]),
);

/** 'primera' → '1ra categoría'; 'general' → 'General'. */
export function categoriaLabel(cat: string): string {
  if (cat === 'general') return 'General';
  const c = CATEGORIAS.find((x) => x.value === cat);
  return c ? `${c.label} categoría` : cat;
}

/** Orden de cuadros: categorías primero (1ra→8va), 'general'/desconocidas al final. */
export function categoriaRank(cat: string): number {
  if (cat === 'general') return 99;
  const idx = CATEGORIAS.findIndex((x) => x.value === cat);
  return idx === -1 ? 98 : idx;
}

/** Peor categoría = mayor índice en la escala (para pareja: la más baja). */
export function peorCategoria(a: CategoriaJugador | null, b: CategoriaJugador | null): CategoriaJugador | null {
  const ra = a ? CATEGORIAS.findIndex((x) => x.value === a) : -1;
  const rb = b ? CATEGORIAS.findIndex((x) => x.value === b) : -1;
  if (ra === -1 && rb === -1) return null;
  return ra >= rb ? a : b;
}
