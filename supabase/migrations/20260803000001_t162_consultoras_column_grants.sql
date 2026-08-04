-- =============================================================================
-- T-162 · Billing gate: el owner deja de poder escribir `plan` y `trial_hasta`
-- =============================================================================
-- Hallazgo A3 de la auditoría de integridad. `consultoras_update_own_owner`
-- (T-011, refactor T-015) habilita UPDATE de la fila ENTERA a cualquier owner
-- del tenant: sin restricción por columna, sin trigger BEFORE que congele nada.
-- El único BEFORE es set_updated_at; T-121 sumó un AFTER que audita, no que
-- previene.
--
-- El gate de facturación cae exactamente a esas dos columnas cuando la
-- consultora no tiene fila en `suscripciones` (src/shared/billing/access.ts:63-70):
--
--     if (consultora.plan === 'trial') {
--       if (!trialHasta || trialHasta < now) return TRIAL_EXPIRED
--     }
--
-- Camino confirmado contra producción: `authenticated` tiene UPDATE a nivel
-- tabla sobre public.consultoras (verificado con information_schema.role_table_grants;
-- es el default de Supabase y ninguna migración lo revocó). Un owner con trial
-- vencido y sin suscripción emite, con su propio JWT y la anon key pública:
--
--     PATCH /rest/v1/consultoras?id=eq.<su_id>   {"trial_hasta": "2099-01-01"}
--
-- La USING pasa (id = current_consultora_id() and is_owner_of_consultora(id)) y
-- el gate vuelve a ok. Queda en audit_log por T-121, pero no se previene.
--
-- FIX: privilegio por columna. Se revoca UPDATE de tabla a anon+authenticated y
-- se re-otorga SOLO sobre las columnas que el cliente de sesión escribe de
-- verdad. El censo de call-sites (grep de `.from('consultoras').update(`) da:
--
--   columna                     cliente          ¿necesita el grant?
--   --------------------------  ---------------  -------------------
--   auto_create_event_on_sign   sesión           SÍ  (settings/consultora/actions.ts:165)
--   logo_storage_path (set)     sesión           SÍ  (api/settings/consultora/logo/route.ts:145)
--   logo_storage_path (clear)   sesión           SÍ  (settings/consultora/actions.ts:79)
--   onboarding_completado_at    service-role     NO  (onboarding/mark-completed.ts:22)
--
-- O sea: DOS columnas. Ojo con el flujo del logo: usa el service-role SOLO para
-- el upload/cleanup del objeto de Storage, y el UPDATE de la columna lo hace con
-- el cliente de SESIÓN a propósito (comentario AUD-003 en logo/route.ts:125-128:
-- "Admin client se usa SOLO para storage upload + cleanup del path anterior").
-- Un grant que lo omita rompe el alta y el borrado de logo — lo cazaron
-- consultora-logo-actions.test.ts (tests 5/6/7) y el E2E consultora-logo.spec.ts.
--
-- `onboarding_completado_at` sí va por service-role, y su docblock explica por
-- qué: el actor que dispara el onboarding puede no ser owner, y la policy es
-- owner-only → con cliente de sesión un member no marcaría nada (RLS silenciosa).
--
-- `name` y `cuit` no tienen UI de edición hoy — si mañana se agrega, este grant
-- va a fallar fuerte y va a exigir sumarla acá deliberadamente, que es el
-- comportamiento que queremos.
--
-- service_role NO se toca: sigue con UPDATE completo (lo usan el webhook de MP,
-- sync_consultora_plan_from_suscripcion y el churn reaper).
--
-- Los privilegios por columna se chequean contra las columnas del SET del
-- statement, NO contra las que toca un trigger: `set_updated_at` sigue pudiendo
-- escribir updated_at sin que el invocante tenga el grant.
--
-- NOTA sobre el header de 20260605000001_t122_consultoras_plan_sync.sql:47, que
-- afirma "el UPDATE de consultoras es service_role-only por RLS". Es falso y lo
-- fue siempre — describe un modelo mental que el schema nunca tuvo. No se
-- corrige ahí porque las migraciones aplicadas son inmutables; a partir de esta
-- migración la afirmación pasa a ser cierta salvo por auto_create_event_on_sign.
-- =============================================================================

-- Timeouts exigidos por squawk (require-timeout-settings). Es la primera
-- migración desde T-151 que trae DDL con lock (drop policy) — las posteriores al
-- lint eran todas `create or replace function`, que no dispara la regla. No es un
-- archivo *_concurrently.sql, así que los timeouts al tope son seguros: no rompen
-- la detección de "corré esto fuera de transacción" de `supabase db push`.
set lock_timeout = '1s';
set statement_timeout = '5s';

-- 1. Cortar el UPDATE de tabla completa.
revoke update on public.consultoras from anon, authenticated;

-- 2. Re-otorgar solo las columnas que el cliente de sesión escribe.
--    anon queda sin UPDATE de ninguna columna (nunca lo necesitó: la policy
--    exige is_owner_of_consultora, que anon no puede satisfacer).
grant update (auto_create_event_on_sign, logo_storage_path)
  on public.consultoras to authenticated;

-- 3. WITH CHECK explícito en la policy (defensa en profundidad).
--    Hoy es redundante —sin grant sobre `id` nadie puede mover la fila a otro
--    tenant— pero deja la policy correcta por sí sola si un grant futuro se
--    amplía sin revisar esto.
drop policy if exists consultoras_update_own_owner on public.consultoras;

create policy consultoras_update_own_owner on public.consultoras
  for update
  using (
    id = public.current_consultora_id()
    and public.is_owner_of_consultora(id)
  )
  with check (
    id = public.current_consultora_id()
    and public.is_owner_of_consultora(id)
  );

comment on policy consultoras_update_own_owner on public.consultoras is
  'T-011 (refactor T-015, hardening T-162): UPDATE solo si es la consultora del '
  'JWT claim Y el user es owner, con WITH CHECK simétrico. El alcance real de '
  'escritura lo acota el grant por columna de T-162: authenticated solo puede '
  'escribir auto_create_event_on_sign y logo_storage_path. plan, trial_hasta, '
  'name, cuit y onboarding_completado_at son service_role-only.';
