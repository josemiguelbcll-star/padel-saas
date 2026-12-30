import { supabase } from '@/lib/supabase';

export const BUCKET_COMPROBANTES = 'comprobantes-pagos';

/** El bucket es privado: links temporales de 1 hora, uno por archivo. */
export async function firmarComprobantes<T extends { storage_path: string }>(
  filas: T[],
): Promise<(T & { url: string })[]> {
  if (filas.length === 0) return [];
  const { data, error } = await supabase.storage
    .from(BUCKET_COMPROBANTES)
    .createSignedUrls(filas.map((f) => f.storage_path), 60 * 60);
  if (error) throw new Error('No pudimos abrir los comprobantes.');
  const urls = new Map(data.map((d) => [d.path, d.signedUrl]));
  return filas.map((f) => ({ ...f, url: urls.get(f.storage_path) ?? '' }));
}
