import { useSyncExternalStore } from 'react';
import {
  getResolvedTheme,
  getThemePreference,
  setThemePreference,
  subscribeTheme,
  toggleTheme,
  type ThemePreference,
} from '@/lib/theme';

/**
 * Hook de tema claro/oscuro.
 * - `theme`: preferencia guardada ('light' | 'dark' | 'system').
 * - `resolvedTheme`: lo que realmente se está viendo.
 * - `setTheme` / `toggle` para la UI.
 */
export function useTheme() {
  const resolvedTheme = useSyncExternalStore(
    subscribeTheme,
    getResolvedTheme,
    () => 'light' as const,
  );
  const theme = useSyncExternalStore(
    subscribeTheme,
    getThemePreference,
    () => 'system' as const,
  );

  return {
    theme: theme as ThemePreference,
    resolvedTheme,
    setTheme: setThemePreference,
    toggle: toggleTheme,
  };
}
