import { fechaHoy } from '@/features/reservas/utils/fechaUtils';

const DIAS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'] as const;

export function sumarDias(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function hhmm(hora: string): string {
  const h = hora.slice(0, 5);
  return h === '24:00' ? '00:00' : h;
}

/** 'Hoy', 'Mañana' o 'Jueves 31'. */
export function diaLargo(iso: string): string {
  const hoy = fechaHoy();
  if (iso === hoy) return 'Hoy';
  if (iso === sumarDias(hoy, 1)) return 'Mañana';
  return diaConNumero(iso);
}

export function diaConNumero(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  return `${DIAS[d.getDay()]} ${d.getDate()}`;
}

export function diaCorto(iso: string): { nombre: string; numero: number } {
  const d = new Date(`${iso}T12:00:00`);
  return {
    nombre: iso === fechaHoy() ? 'Hoy' : (DIAS[d.getDay()] ?? '').slice(0, 3),
    numero: d.getDate(),
  };
}

export function yaPaso(fecha: string, hora: string): boolean {
  return new Date(`${fecha}T${hhmm(hora)}:00`).getTime() + (hora.startsWith('24') ? 86_400_000 : 0) < Date.now();
}

export function pesos(n: number): string {
  return `$${Math.round(n).toLocaleString('es-AR')}`;
}

export function primerNombre(nombre: string): string {
  return nombre.trim().split(/\s+/)[0] ?? nombre;
}

export function iniciales(nombre: string): string {
  const p = nombre.trim().split(/\s+/).filter(Boolean);
  return ((p[0]?.[0] ?? '?') + (p.length > 1 ? (p[p.length - 1]?.[0] ?? '') : (p[0]?.[1] ?? ''))).toUpperCase();
}

/** "Falta uno", "Faltan dos"… */
export function textoFaltan(n: number): string {
  const palabras = ['cero', 'uno', 'dos', 'tres'];
  return n === 1 ? 'Falta uno' : `Faltan ${palabras[n] ?? n}`;
}

/** '7ta' es como lo guarda la base; se lee '7ma'. */
export function nombreCategoria(c: string): string {
  return c === '7ta' ? '7ma' : c;
}

export function mensajeError(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e && typeof e.message === 'string') return e.message;
  return 'Algo salió mal. Probá de nuevo.';
}

export type Franja = 'Mañana' | 'Tarde' | 'Noche';
export const FRANJAS: readonly Franja[] = ['Mañana', 'Tarde', 'Noche'];

export function franjaDe(hora: string): Franja {
  if (hora < '05:00' || hora >= '18:30') return 'Noche';
  return hora < '13:00' ? 'Mañana' : 'Tarde';
}
