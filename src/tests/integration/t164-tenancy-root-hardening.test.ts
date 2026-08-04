/**
 * T-164 · Raíz de tenancy: `create_consultora_and_owner` cerrada + claim determinista.
 *
 * Hallazgo A1 de la auditoría. Dos piezas que sólo eran peligrosas juntas:
 *
 *  1. La RPC estaba granteada a `authenticated` y no compara `p_user_id` contra
 *     `auth.uid()`. Como PostgREST expone `/rpc/`, cualquier logueado podía
 *     auto-servirse consultoras (cada una con su trial 14d limpio) o insertarle
 *     al uuid de un TERCERO una segunda membership: el UNIQUE es
 *     `(user_id, consultora_id)`, NO `(user_id)`.
 *  2. `custom_access_token_hook` resolvía el claim con `limit 1` SIN `order by`,
 *     bajo un comentario que afirmaba que "el UNIQUE ya garantiza maximo 1" —
 *     falso, es compuesto. Con dos memberships el claim quedaba no determinista:
 *     la víctima podía terminar con `consultora_id` apuntando al tenant del
 *     atacante (sus datos desaparecen tras la RLS, sus escrituras aterrizan en el
 *     tenant equivocado).
 *
 * El test 4 es el que importa: monta las DOS memberships y verifica que gana la
 * MÁS VIEJA. Con `order by created_at asc, id asc` una fila plantada (siempre
 * posterior) no puede secuestrar el claim.
 *
 * Correr local: `set -a && source .env.local && set +a && pnpm test:integration src/tests/integration/t164-tenancy-root-hardening.test.ts`.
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

const INSUFFICIENT_PRIVILEGE = '42501';

const admin = createSbClient<Database>(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const anon = createSbClient<Database>(url, anonKey, { auth: { persistSession: false } });

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const password = 'TestPassword123!';
const emailAtacante = `t164-atacante-${runId}@example.com`;
const emailVictima = `t164-victima-${runId}@example.com`;

let atacanteId: string;
let victimaId: string;
let consultoraVictimaId: string;
let consultoraAtacanteId: string;
let clientAtacante: SupabaseClient<Database>;

beforeAll(async () => {
  consultoraVictimaId = (
    await createTestConsultora(admin, { name: 'T164 victima', slug: `t164-victima-${runId}` })
  ).id;
  consultoraAtacanteId = (
    await createTestConsultora(admin, { name: 'T164 atacante', slug: `t164-atacante-${runId}` })
  ).id;
  const uA = await admin.auth.admin.createUser({
    email: emailAtacante,
    password,
    email_confirm: true,
  });
  if (uA.error || !uA.data.user)
    throw new Error(`createUser atacante: ${JSON.stringify(uA.error)}`);
  atacanteId = uA.data.user.id;

  const uV = await admin.auth.admin.createUser({
    email: emailVictima,
    password,
    email_confirm: true,
  });
  if (uV.error || !uV.data.user) throw new Error(`createUser victima: ${JSON.stringify(uV.error)}`);
  victimaId = uV.data.user.id;

  await admin.from('consultora_members').insert([
    { user_id: atacanteId, consultora_id: consultoraAtacanteId, role: 'owner' },
    { user_id: victimaId, consultora_id: consultoraVictimaId, role: 'owner' },
  ]);

  const sb = createSbClient<Database>(url, anonKey, { auth: { persistSession: false } });
  await sb.auth.signInWithPassword({ email: emailAtacante, password });
  clientAtacante = sb;
});

afterAll(async () => {
  await Promise.all([
    admin.auth.admin.deleteUser(atacanteId).catch(() => {}),
    admin.auth.admin.deleteUser(victimaId).catch(() => {}),
  ]);
});

describe('T-164 · create_consultora_and_owner es service_role-only', () => {
  it('1. un usuario LOGUEADO no puede auto-servirse una consultora', async () => {
    const { error } = await clientAtacante.rpc('create_consultora_and_owner', {
      p_user_id: atacanteId,
      p_name: `T164 self service ${runId}`,
    });

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('2. un usuario LOGUEADO no puede plantarle una membership a un tercero', async () => {
    const { error } = await clientAtacante.rpc('create_consultora_and_owner', {
      p_user_id: victimaId, // uuid ajeno: la función nunca lo comparó con auth.uid()
      p_name: `T164 plantada ${runId}`,
    });

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);

    // La víctima sigue con UNA sola membership, la suya.
    const { data } = await admin
      .from('consultora_members')
      .select('consultora_id')
      .eq('user_id', victimaId);
    expect(data).toHaveLength(1);
    expect(data?.[0]?.consultora_id).toBe(consultoraVictimaId);
  });

  it('3. anon tampoco (cobertura preexistente, no debe regresionar)', async () => {
    const { error } = await anon.rpc('create_consultora_and_owner', {
      p_user_id: victimaId,
      p_name: 'T164 anon',
    });

    expect(error).not.toBeNull();
    expect(error?.code).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

describe('T-164 · el claim del JWT es determinista', () => {
  it('4. con DOS memberships gana la más vieja: una plantada no secuestra el tenant', async () => {
    // Simulamos el estado que la RPC abierta permitía alcanzar: una membership
    // posterior hacia el tenant del atacante. La insertamos con admin porque el
    // camino que la producía ya está cerrado por los tests de arriba.
    const { error: insErr } = await admin
      .from('consultora_members')
      .insert({ user_id: victimaId, consultora_id: consultoraAtacanteId, role: 'member' });
    expect(insErr).toBeNull();

    const { data, error } = await admin.rpc('custom_access_token_hook', {
      event: {
        user_id: victimaId,
        claims: { sub: victimaId, app_metadata: { provider: 'email' } },
      },
    });
    expect(error).toBeNull();

    const out = data as { claims?: { app_metadata?: Record<string, unknown> } };
    // Gana la membership original (más vieja), NO la plantada.
    expect(out.claims?.app_metadata?.consultora_id).toBe(consultoraVictimaId);
    expect(out.claims?.app_metadata?.consultora_role).toBe('owner');

    // Limpieza: dejamos a la víctima como estaba.
    await admin
      .from('consultora_members')
      .delete()
      .eq('user_id', victimaId)
      .eq('consultora_id', consultoraAtacanteId);
  });

  it('5. el hook es estable: 3 invocaciones seguidas dan el mismo consultora_id', async () => {
    const ids = new Set<unknown>();
    for (let i = 0; i < 3; i++) {
      const { data } = await admin.rpc('custom_access_token_hook', {
        event: { user_id: victimaId, claims: { sub: victimaId, app_metadata: {} } },
      });
      const out = data as { claims?: { app_metadata?: Record<string, unknown> } };
      ids.add(out.claims?.app_metadata?.consultora_id);
    }
    expect(ids.size).toBe(1);
    expect([...ids][0]).toBe(consultoraVictimaId);
  });
});
