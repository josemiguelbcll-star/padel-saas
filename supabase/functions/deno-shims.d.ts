// Shims mínimos del runtime Deno para que el TS server del IDE no marque
// falsos errores en las edge functions. Estas funciones corren en Deno
// (Supabase Edge Functions), no en el bundle de Vite; el typecheck real
// lo hace Deno al deployar.

declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
  serve(
    handler: (req: Request) => Response | Promise<Response>,
  ): void;
};

// Imports por URL (esm.sh) que usa Deno — TS no puede resolverlos.
declare module 'https://esm.sh/*';
declare module 'jsr:*';
