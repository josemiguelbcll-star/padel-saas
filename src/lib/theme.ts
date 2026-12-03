/**
 * Tema claro/oscuro de la app.
 *
 * - Preferencia persistida en localStorage (`matchgo-theme`):
 *   'light' | 'dark' | 'system' (default cuando no hay nada guardado).
 * - La clase `.dark` va en <html> (tailwind `darkMode: ['class']` +
 *   variables CSS en globals.css). El script inline de index.html la
 *   aplica ANTES del primer paint para evitar flash claro→oscuro.
 * - `initTheme()` engancha el listener de `prefers-color-scheme` para
 *   el modo 'system' (se llama una vez desde main.tsx).
 */

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'matchgo-theme';
const CHANGE_EVENT = 'matchgo-theme-change';

function readStored(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    /* localStorage no disponible (modo privado extremo) */
  }
  return 'system';
}

export function systemPrefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches === true
  );
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'system') return systemPrefersDark() ? 'dark' : 'light';
  return pref;
}

export function getThemePreference(): ThemePreference {
  return readStored();
}

export function getResolvedTheme(): ResolvedTheme {
  return resolveTheme(readStored());
}

function applyResolved(theme: ResolvedTheme): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  // La meta theme-color pinta la status bar / chrome del SO.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute(
      'content',
      theme === 'dark' ? '#0B0B0F' : '#0B1F4D',
    );
  }
}

export function setThemePreference(pref: ThemePreference): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    /* sin persistencia: igual aplicamos en memoria */
  }
  applyResolved(resolveTheme(pref));
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function toggleTheme(): void {
  const next: ThemePreference =
    getResolvedTheme() === 'dark' ? 'light' : 'dark';
  setThemePreference(next);
}

/**
 * Inicialización única (main.tsx): aplica el tema guardado/sistema y
 * escucha cambios del SO cuando la preferencia es 'system'. El HTML ya
 * trae un script inline que cubre el primer paint.
 */
export function initTheme(): void {
  applyResolved(getResolvedTheme());
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener('change', () => {
    if (readStored() === 'system') {
      applyResolved(getResolvedTheme());
      window.dispatchEvent(new Event(CHANGE_EVENT));
    }
  });
}

/** Suscripción para React (useSyncExternalStore). */
export function subscribeTheme(onChange: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => window.removeEventListener(CHANGE_EVENT, onChange);
}
