/**
 * T-162 · Grants por columna sobre `public.consultoras` (hallazgo A3 de la
 * auditoría de integridad).
 *
 * Antes de esta migración, `consultoras_update_own_owner` habilitaba UPDATE de
 * la fila entera a cualquier owner, y `getBillingStatus` cae a `plan`/
 * `trial_hasta` cuando no hay suscripción → un owner con trial vencido se
 * auto-extendía el trial con un PATCH y su propio JWT.
 *
 * Lo que fija este test:
 *  - `authenticated` puede escribir SOLO `auto_create_event_on_sign`
 *    (settings/consultora/actions.ts:165) y `logo_storage_path`
 *    (api/settings/consultora/logo/route.ts:145 + settings/consultora/actions.ts:79).
 *  - `plan` y `trial_hasta` son service_role-only → el bypass del gate está muerto.
 *  - `name`/`cuit` tampoco: si mañana se agrega UI de edición, este test falla y
 *    obliga a sumar la columna al grant deliberadamente (ese es el punto).
 *  - service_role conserva UPDATE completo (lo necesitan el webhook de MP,
 *    sync_consultora_plan_from_suscripcion y el churn reaper).
 *  - La policy sigue exigiendo owner: un member no escribe ni la columna abierta.
 *
 * OJO con `logo_storage_path` (test 5): el flujo del logo usa service-role SOLO
 * para el objeto de Storage, y el UPDATE de la columna va con el cliente de
 * SESIÓN a propósito (AUD-003, logo/route.ts:125-128). La primera versión de
 * esta migración lo omitió del grant y rompió el alta/borrado de logo; lo
 * cazaron consultora-logo-actions.test.ts (5/6/7) y el E2E consultora-logo.spec.ts.
 *
 * Correr local: `set -a && source .env.local && set +a && pnpm test:integration src/tests/integration/t162-consultoras-column-grants.test.ts`.
 */
import type { Database } from '@/shared/supabase/types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient as createSbClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestConsultora } from './helpers/consultora';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !anonKey || !serviceKey) {
  throw new Error(
    'Tests requieren NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY y SUPABASE_SERVICE_ROLE_KEY.\n' +
      'Correr con: `set -a && source .env.local && set +a && pnpm test:integration`',
  );
}

const admin = createSbClient<Database>(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const slugA = `t162-a-${runId}`;
const slugB = `t162-b-${runId}`;
const emailOwnerA = `t162-owner-a-${runId}@example.com`;
const emailMemberA = `t162-member-a-${runId}@example.com`;
const emailOwnerB = `t162-owner-b-${runId}@example.com`;
const password = 'TestPassword123!';

/** Postgres insufficient_privilege — lo que devuelve PostgREST al violar un grant por columna. */
const INSUFFICIENT_PRIVILEGE = '42501';

let cAId: string;
let cBId: string;
let ownerAId: string;
let memberAId: string;
let ownerBId: string;
let clientOwnerA: SupabaseClient<Database>;
let clientMemberA: SupabaseClient<Database>;
let clientOwnerB: SupabaseClient<Database>;

beforeAll(async () => {
  // Consultoras — secuenciales: Promise.all sobre admin sufre flakiness de red
  // en sa-east-1 (ConnectTimeoutError UND_ERR), mismo criterio que clientes-rls.
  cAId = (await createTestConsultora(admin, { name: 'T162 cA', slug: slugA })).id;
  cBId = (await createTestConsultora(admin, { name: 'T162 cB', slug: slugB })).id;

  const uOA = await admin.auth.admin.createUser({
    email: emailOwnerA,
    password,
    email_confirm: true,
  });
  if (uOA.error || !uOA.data.user)
    throw new Error(`createUser ownerA: ${JSON.stringify(uOA.error)}`);
  ownerAId = uOA.data.user.id;

  const uMA = await admin.auth.admin.createUser({
    email: emailMemberA,
    password,
    email_confirm: true,
  });
  if (uMA.error || !uMA.data.user)
    throw new Error(`createUser memberA: ${JSON.stringify(uMA.error)}`);
  memberAId = uMA.data.user.id;

  const uOB = await admin.auth.admin.createUser({
    email: emailOwnerB,
    password,
    email_confirm: true,
  });
  if (uOB.error || !uOB.data.user)
    throw new Error(`createUser ownerB: ${JSON.stringify(uOB.error)}`);
  ownerBId = uOB.data.user.id;

  await admin.from('consultora_members').insert([
    { user_id: ownerAId, consultora_id: cAId, role: 'owner' },
    { user_id: memberAId, consultora_id: cAId, role: 'member' },
    { user_id: ownerBId, consultora_id: cBId, role: 'owner' },
  ]);

  // Claim JWT (T-016 fast-path) — current_consultora_id() lo lee.
  await Promise.all([
    admin.auth.admin.updateUserById(ownerAId, { app_metadata: { consultora_id: cAId } }),
    admin.auth.admin.updateUserById(memberAId, { app_metadata: { consultora_id: cAId } }),
    admin.auth.admin.updateUserById(ownerBId, { app_metadata: { consultora_id: cBId } }),
  ]);

  const sbOA = createSbClient<Database>(url, anonKey, { auth: { persistSession: false } });
  await sbOA.auth.signInWithPassword({ email: emailOwnerA, password });
  clientOwnerA = sbOA;

  const sbMA = createSbClient<Database>(url, anonKey, { auth: { persistSession: false } });
  await sbMA.auth.signInWithPassword({ email: emailMemberA, password });
  clientMemberA = sbMA;

  const sbOB = createSbClient<Database>(url, anonKey, { auth: { persistSession: false } });
  await sbOB.auth.signInWithPassword({ email: emailOwnerB, password });
  clientOwnerB = sbOB;
});

afterAll(async () => {
  await Promise.all([
    admin.auth.admin.deleteUser(ownerAId).catch(() => {}),
    admin.auth.admin.deleteUser(memberAId).catch(() => {}),
    admin.auth.admin.deleteUser(ownerBId).catch(() => {}),
  ]);
});

describe('T-162 · el bypass del billing gate está cerrado', () => {
  it('1. owner NO puede escribir trial_hasta (era el bypass)', async () => {
    const futuro = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await clientOwnerA
      .from('consultoras')
      .update({ trial_hasta: futuro })
      .eq('id', cAId);

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);

    // Y la fila no cambió: lo verificamos con admin (bypassa RLS).
    const { data } = await admin.from('consultoras').select('trial_hasta').eq('id', cAId).single();
    expect(data?.trial_hasta).not.toBe(futuro);
  });

  it('2. owner NO puede escribir plan', async () => {
    const { error } = await clientOwnerA.from('consultoras').update({ plan: 'pro' }).eq('id', cAId);

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);

    const { data } = await admin.from('consultoras').select('plan').eq('id', cAId).single();
    expect(data?.plan).toBe('trial');
  });

  it('3. owner NO puede escribir name/cuit (no hay UI hoy; si se agrega, este test obliga a ampliar el grant)', async () => {
    const { error } = await clientOwnerA
      .from('consultoras')
      .update({ name: 'Renombrada' })
      .eq('id', cAId);

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

describe('T-162 · lo que SÍ tiene que seguir funcionando', () => {
  it('4. owner puede escribir auto_create_event_on_sign', async () => {
    const { error } = await clientOwnerA
      .from('consultoras')
      .update({ auto_create_event_on_sign: false })
      .eq('id', cAId);

    expect(error).toBeNull();

    const { data } = await admin
      .from('consultoras')
      .select('auto_create_event_on_sign')
      .eq('id', cAId)
      .single();
    expect(data?.auto_create_event_on_sign).toBe(false);
  });

  it('5. owner puede escribir logo_storage_path (el flujo del logo lo hace con cliente de sesión, no service-role)', async () => {
    const path = `${cAId}/logo-t162.png`;
    const { error } = await clientOwnerA
      .from('consultoras')
      .update({ logo_storage_path: path })
      .eq('id', cAId);

    expect(error).toBeNull();

    // Y el clear (removeConsultoraLogoAction) también va por sesión.
    const { error: clearError } = await clientOwnerA
      .from('consultoras')
      .update({ logo_storage_path: null })
      .eq('id', cAId);

    expect(clearError).toBeNull();
  });

  it('6. service_role conserva UPDATE completo (webhook MP / churn reaper / plan sync)', async () => {
    const futuro = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const { error } = await admin
      .from('consultoras')
      .update({ plan: 'pro', trial_hasta: futuro })
      .eq('id', cBId);

    expect(error).toBeNull();

    const { data } = await admin.from('consultoras').select('plan').eq('id', cBId).single();
    expect(data?.plan).toBe('pro');
  });
});

describe('T-162 · la policy sigue mandando (grant y policy son ortogonales)', () => {
  it('7. member NO puede escribir ni la columna abierta: la policy exige owner', async () => {
    // El grant por columna deja pasar el statement, así que NO hay error 42501:
    // corta la policy y PostgREST devuelve 0 filas afectadas.
    const { error, data } = await clientMemberA
      .from('consultoras')
      .update({ auto_create_event_on_sign: true })
      .eq('id', cAId)
      .select('id');

    expect(error).toBeNull();
    expect(data).toEqual([]);

    const { data: row } = await admin
      .from('consultoras')
      .select('auto_create_event_on_sign')
      .eq('id', cAId)
      .single();
    expect(row?.auto_create_event_on_sign).toBe(false); // sigue el valor del test 4
  });

  it('8. owner de cB no toca la consultora cA (cross-tenant)', async () => {
    const { error, data } = await clientOwnerB
      .from('consultoras')
      .update({ auto_create_event_on_sign: true })
      .eq('id', cAId)
      .select('id');

    expect(error).toBeNull();
    expect(data).toEqual([]);
  });
});
