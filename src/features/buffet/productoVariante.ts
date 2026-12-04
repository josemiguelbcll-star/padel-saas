/**
 * Etiqueta de variante de un producto (talle · color) para mostrarla
 * debajo del nombre en listados donde hay muchos productos con el
 * mismo nombre base (importaciones por variante).
 */
export function productoVarianteLabel(producto: {
  talla?: string | null;
  color?: string | null;
}): string | null {
  const partes = [producto.talla, producto.color]
    .map((v) => v?.trim())
    .filter((v): v is string => !!v);
  return partes.length > 0 ? partes.join(' · ') : null;
}
