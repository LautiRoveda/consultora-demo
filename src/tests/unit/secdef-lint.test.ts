// T-163 · Unit del lint de grants sobre funciones `security definer`.
//
// La regla no es "¿tiene revoke?" sino "¿el revoke NOMBRA a anon?". Esa distinción
// es todo el ticket: en Supabase `revoke ... from public` no quita el grant nominal
// que ALTER DEFAULT PRIVILEGES le da a anon, así que las 3 funciones que la
// auditoría 2026-08-03 encontró abiertas TENÍAN revoke y estaban igual expuestas.
//
// El caso más importante es el bloque "regresión histórica": es el texto real de la
// migración que abrió el agujero crítico. Si el lint no lo marca, no sirve.
//
// Inputs inline como template literals (untagged → prettier no reformatea su
// contenido; evita el hazard de fixtures .md). Importa el .mjs que usa el CI.
import { describe, expect, it } from 'vitest';

import { extractSecdefPragmas, findSecdefViolations } from '../../../scripts/lib/secdef-lint.mjs';

const names = (sql: string) =>
  findSecdefViolations(sql)
    .map((v: { name: string }) => v.name)
    .sort();

describe('findSecdefViolations · DISPARA', () => {
  it('security definer sin ningún revoke', () => {
    expect(
      names(`
create or replace function public.peligrosa()
returns void
language plpgsql
security definer
set search_path = ''
as $$ begin perform 1; end; $$;
`),
    ).toEqual(['peligrosa']);
  });

  it('revoke que solo nombra `public` — el bug de T-031/T-109 (anon sobrevive)', () => {
    expect(
      names(`
create or replace function public.set_cron_vault_secret(secret_name text, new_value text)
returns void
language plpgsql
security definer
set search_path = ''
as $$ begin perform 1; end; $$;

revoke all on function public.set_cron_vault_secret(text, text) from public;
grant execute on function public.set_cron_vault_secret(text, text) to service_role;
`),
    ).toEqual(['set_cron_vault_secret']);
  });

  it('revoke `from public, authenticated` pero sin anon — el bug de process_epp_weekly_summary', () => {
    expect(
      names(`
create or replace function public.process_epp_weekly_summary()
returns void
language plpgsql
security definer
set search_path = ''
as $$ begin perform 1; end; $$;

revoke execute on function public.process_epp_weekly_summary() from public, authenticated;
`),
    ).toEqual(['process_epp_weekly_summary']);
  });
});

describe('findSecdefViolations · NO dispara', () => {
  it('revoke que nombra anon explícitamente (el patrón correcto)', () => {
    expect(
      names(`
create or replace function public.ok_fn()
returns void
language plpgsql
security definer
set search_path = ''
as $$ begin perform 1; end; $$;

revoke all on function public.ok_fn() from public, anon, authenticated;
grant execute on function public.ok_fn() to service_role;
`),
    ).toEqual([]);
  });

  it('security invoker (default): corre con permisos del llamador, no escala', () => {
    expect(
      names(`
create or replace function public.invoker_fn()
returns void
language plpgsql
as $$ begin perform 1; end; $$;
`),
    ).toEqual([]);
  });

  it('returns trigger: PostgREST no la expone en /rpc/, Postgres rechaza la llamada directa', () => {
    expect(
      names(`
create or replace function public.audit_algo()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$ begin return new; end; $$;
`),
    ).toEqual([]);
  });

  it('el cuerpo de la función no confunde al parser (security definer adentro de un string)', () => {
    expect(
      names(`
create or replace function public.otra_fn()
returns void
language plpgsql
security definer
set search_path = ''
as $$ begin raise notice 'security definer returns trigger'; end; $$;

revoke all on function public.otra_fn() from public, anon, authenticated;
`),
    ).toEqual([]);
  });

  it('pragma de allow silencia', () => {
    expect(
      names(`
-- lint:secdef-allow helper_fn — authenticated la invoca desde las policies RLS
create or replace function public.helper_fn(p_id uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$ select true $$;
`),
    ).toEqual([]);
  });
});

describe('extractSecdefPragmas', () => {
  it('junta los nombres silenciados', () => {
    const p = extractSecdefPragmas(`
-- lint:secdef-allow uno — motivo
-- lint:secdef-allow dos — otro motivo
`);
    expect([...p].sort()).toEqual(['dos', 'uno']);
  });
});
