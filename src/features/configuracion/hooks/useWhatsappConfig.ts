import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { supabase } from '@/lib/supabase';
import { mapPostgrestError } from '@/lib/dbErrors';

export const WHATSAPP_CONFIG_QUERY_KEY = ['whatsapp_config'] as const;

export interface ClubWhatsappConfig {
  club_id: number;
  activo: boolean;
  phone_number_id: string | null;
  waba_id: string | null;
  access_token: string | null;
  numero_mostrar: string | null;
  template_name: string;
  idioma_template: string;
  created_at: string;
  updated_at: string;
}

/**
 * Config de WhatsApp Business del club (migración 0212). RLS: solo admin
 * puede leerla — el access_token de Meta es secreto del club.
 */
export function useWhatsappConfig(
  clubId: number | null,
): UseQueryResult<ClubWhatsappConfig | null, Error> {
  return useQuery<ClubWhatsappConfig | null, Error>({
    queryKey: [...WHATSAPP_CONFIG_QUERY_KEY, clubId],
    enabled: clubId !== null,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('club_whatsapp_config')
        .select('*')
        .eq('club_id', clubId as number)
        .maybeSingle();
      if (error) throw new Error(mapPostgrestError(error));
      return (data as ClubWhatsappConfig | null) ?? null;
    },
  });
}

export interface WhatsappConfigInput {
  club_id: number;
  activo: boolean;
  phone_number_id: string | null;
  waba_id: string | null;
  /** Solo se envía si el usuario cargó uno nuevo; null = conservar el guardado. */
  access_token: string | null;
  keep_token?: boolean;
  numero_mostrar: string | null;
  template_name: string;
  idioma_template: string;
}

/**
 * Upsert de la config. Si `keep_token` es true no se toca access_token
 * (el formulario lo muestra enmascarado y solo se pisa si se escribe uno).
 */
export function useGuardarWhatsappConfig(): UseMutationResult<
  ClubWhatsappConfig,
  Error,
  WhatsappConfigInput
> {
  const queryClient = useQueryClient();
  return useMutation<ClubWhatsappConfig, Error, WhatsappConfigInput>({
    mutationFn: async (input) => {
      const row: Record<string, unknown> = {
        club_id: input.club_id,
        activo: input.activo,
        phone_number_id: input.phone_number_id,
        waba_id: input.waba_id,
        numero_mostrar: input.numero_mostrar,
        template_name: input.template_name,
        idioma_template: input.idioma_template,
        updated_at: new Date().toISOString(),
      };
      if (!input.keep_token) {
        row.access_token = input.access_token;
      }

      // Upsert manual: si existe y keep_token, preservamos el token actual.
      const { data: existing } = await supabase
        .from('club_whatsapp_config')
        .select('access_token')
        .eq('club_id', input.club_id)
        .maybeSingle();

      if (existing && input.keep_token) {
        row.access_token = existing.access_token;
      } else if (input.access_token === null) {
        row.access_token = null;
      }

      const { data, error } = await supabase
        .from('club_whatsapp_config')
        .upsert(row, { onConflict: 'club_id' })
        .select()
        .single();
      if (error) throw new Error(mapPostgrestError(error));
      return data as ClubWhatsappConfig;
    },
    onSuccess: (_d, input) => {
      void queryClient.invalidateQueries({
        queryKey: [...WHATSAPP_CONFIG_QUERY_KEY, input.club_id],
      });
    },
  });
}

export interface TestWhatsappInput {
  club_id: number;
  telefono: string;
}

export interface TestWhatsappResult {
  ok: boolean;
  message_id?: string | null;
  detalle?: string;
  error?: string;
}

/**
 * Envía un mensaje de prueba vía la edge function `whatsapp-test`
 * (verifica que el caller sea admin del club).
 */
export function useTestWhatsapp(): UseMutationResult<
  TestWhatsappResult,
  Error,
  TestWhatsappInput
> {
  return useMutation<TestWhatsappResult, Error, TestWhatsappInput>({
    mutationFn: async (input) => {
      const { data, error } = await supabase.functions.invoke(
        'whatsapp-test',
        { body: input },
      );
      if (error) {
        // functions.invoke devuelve FunctionsHttpError con el body en context.
        const ctx = (error as { context?: Response }).context;
        if (ctx && typeof ctx.json === 'function') {
          try {
            const body = (await ctx.json()) as { error?: string };
            throw new Error(body?.error ?? error.message);
          } catch (e) {
            if (e instanceof Error && e.message) throw e;
          }
        }
        throw new Error(error.message || 'No pudimos enviar la prueba.');
      }
      return data as TestWhatsappResult;
    },
  });
}
