-- =============================================================================
-- T-164 · Raíz de tenancy: cerrar `create_consultora_and_owner` + claim determinista
-- =============================================================================
-- Hallazgo A1 de la auditoría de integridad. Dos piezas que sólo son peligrosas
-- juntas.
--
-- PIEZA 1 — la RPC está granteada a `authenticated` y no valida `p_user_id`.
-- `create_consultora_and_owner(p_user_id, p_name)` es `security definer` e
-- inserta en `consultora_members` el `p_user_id` que RECIBE, sin compararlo
-- contra `auth.uid()`. Como PostgREST expone `/rpc/`, cualquier usuario logueado
-- puede:
--   (a) auto-servirse consultoras nuevas, cada una con su trial 14d limpio y su
--       propio billing gate; o
--   (b) insertarle al uuid de un TERCERO una segunda fila de membership — el
--       UNIQUE es `(user_id, consultora_id)`, NO `(user_id)`
--       (20260511000615_tenancy.sql:58), así que no lo impide.
--
-- PIEZA 2 — el claim del JWT se resolvía de forma NO determinista.
-- `custom_access_token_hook` hacía `... where user_id = v_user_id limit 1` SIN
-- `order by`, con un comentario que afirmaba "el UNIQUE en consultora_members ya
-- garantiza maximo 1". **Eso es falso**: el UNIQUE es compuesto. Con dos
-- memberships, Postgres puede devolver cualquiera de las dos, y el claim
-- `consultora_id` de la víctima podía terminar apuntando al tenant del atacante:
-- sus datos propios desaparecen (la RLS filtra por el claim) y sus escrituras
-- nuevas aterrizan en el tenant equivocado.
--
-- FIX 1: revocar `execute` a `authenticated`. El único caller productivo es la
-- server action de signup, que la invoca con **service-role** a propósito
-- (src/app/(auth)/signup/actions.ts:161) — y hay un test de regresión que explica
-- por qué (T-012/T-013: la sesión de signUp() no se propaga en cookies dentro de
-- la misma request, así que con el client de sesión la RPC corría con rol `anon`
-- efectivo). Todos los tests la invocan con admin; el único que usa anon ya
-- espera `permission denied` (signup.test.ts:167).
--
-- FIX 2: `order by created_at asc, id asc` en el hook. No sólo lo vuelve
-- determinista: hace ganar SIEMPRE a la membership MÁS VIEJA, así que una fila
-- plantada (necesariamente posterior) no puede secuestrar el claim. Es defensa en
-- profundidad — con FIX 1 el vector de plantado ya queda cerrado.
--
-- POR QUÉ NO SE AGREGA `unique (user_id)`: el schema soporta m2m a propósito
-- (`my_consultora_ids()` devuelve `setof uuid`, y el comentario de la tabla dice
-- "MVP single-tenant per user pero el schema soporta m2m"). Una constraint acá
-- cerraría esa puerta de diseño para arreglar algo que el `order by` ya resuelve.
-- Lo que sí se corrige es el comentario que afirmaba lo que no era.
--
-- El cuerpo del hook se re-emite VERBATIM salvo esas dos líneas (el select y su
-- comentario). Misma firma → sin drift en types.ts.
-- =============================================================================

set lock_timeout = '1s';
set statement_timeout = '5s';

-- -----------------------------------------------------------------------------
-- FIX 1 · create_consultora_and_owner: service_role únicamente
-- -----------------------------------------------------------------------------
revoke all on function public.create_consultora_and_owner(uuid, text)
  from public, anon, authenticated;
grant execute on function public.create_consultora_and_owner(uuid, text) to service_role;

comment on function public.create_consultora_and_owner(uuid, text) is
  'T-012 (hardening T-164): signup atomico. Crea consultora (trial 14d, slug '
  'normalizado + suffix) + consultora_members (owner). SOLO service_role: la '
  'función no valida p_user_id contra auth.uid(), así que con grant a '
  'authenticated cualquiera podía auto-servirse consultoras o plantarle una '
  'membership a un tercero. El único caller es la server action de signup, que ya '
  'usa service-role (ver regresión T-012/T-013).';

-- -----------------------------------------------------------------------------
-- FIX 2 · custom_access_token_hook: resolución determinista del claim
-- -----------------------------------------------------------------------------
create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id        uuid;
  v_consultora_id  uuid;
  v_role           text;
  v_claims         jsonb;
begin
  v_user_id := (event ->> 'user_id')::uuid;
  v_claims  := coalesce(event -> 'claims', '{}'::jsonb);

  -- T-164: `order by created_at asc, id asc` explícito. El comentario anterior
  -- decía que "el UNIQUE en consultora_members ya garantiza maximo 1" — FALSO:
  -- el UNIQUE es (user_id, consultora_id), compuesto. Sin order by, con dos
  -- memberships Postgres puede devolver cualquiera y el claim queda no
  -- determinista. Ordenar por la más vieja hace que una membership plantada
  -- (siempre posterior) no pueda secuestrar el tenant del user.
  select consultora_id, role
    into v_consultora_id, v_role
    from public.consultora_members
    where user_id = v_user_id
    order by created_at asc, id asc
    limit 1;

  if v_consultora_id is null then
    -- User sin membership (signup en flight, user huerfano, etc.). Devolvemos
    -- event sin tocar: current_consultora_id() dara NULL, policies dan 0 rows,
    -- el client maneja el caso via fallback T-013.
    return event;
  end if;

  if v_claims -> 'app_metadata' is null then
    v_claims := jsonb_set(v_claims, '{app_metadata}', '{}'::jsonb, true);
  end if;

  v_claims := jsonb_set(
    v_claims,
    '{app_metadata,consultora_id}',
    to_jsonb(v_consultora_id::text),
    true
  );
  v_claims := jsonb_set(
    v_claims,
    '{app_metadata,consultora_role}',
    to_jsonb(v_role),
    true
  );

  return jsonb_set(event, '{claims}', v_claims, true);

exception when others then
  -- Critical path de auth: nunca tirar. raise warning (no notice) porque notice
  -- se suprime en muchos clientes; warning aparece prioritario en pg_log y es
  -- consumible via Sentry post follow-up T-016-FU1.
  raise warning 'custom_access_token_hook fallo para user %: % %',
    v_user_id, sqlstate, sqlerrm;
  return event;
end;
$$;

comment on function public.custom_access_token_hook(jsonb) is
  'T-016 (hardening T-164): Supabase Auth Hook. Inyecta app_metadata.consultora_id '
  '+ consultora_role desde consultora_members, resolviendo la membership MÁS VIEJA '
  '(order by created_at asc, id asc) para que el claim sea determinista y una '
  'membership plantada no pueda secuestrar el tenant. Defensive: si falla devuelve '
  'event sin tocar y emite raise warning.';

-- Grants idénticos a T-016. Se re-emiten porque `create or replace` preserva la
-- ACL pero el lint de T-163 exige que el revoke nombre `anon` en el mismo archivo.
revoke all on function public.custom_access_token_hook(jsonb)
  from public, anon, authenticated;
grant execute on function public.custom_access_token_hook(jsonb)
  to supabase_auth_admin, service_role;
