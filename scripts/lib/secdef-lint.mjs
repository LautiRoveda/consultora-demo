// T-163 · Lint: toda función `security definer` NUEVA debe revocarse nombrando `anon`.
//
// POR QUÉ EXISTE, y por qué la regla no es "¿tiene revoke?":
// En Supabase, `revoke ... from public` NO cierra la función. El proyecto corre
// `ALTER DEFAULT PRIVILEGES ... GRANT EXECUTE ON FUNCTIONS TO anon, authenticated`,
// que otorga grants NOMINALES a esos roles; revocar de PUBLIC no los toca.
//
// Eso produjo el hallazgo crítico de la auditoría 2026-08-03:
// `set_cron_vault_secret` declaraba en su comentario "Restringido a service_role",
// tenía su `revoke ... from public`, y seguía siendo invocable por `anon` vía
// `POST /rest/v1/rpc/...` con la anon key pública. Junto con
// `process_pending_reminders` (también abierta) permitía repuntar el
// `cron_dispatch_base_url` de Vault y exfiltrar el INTERNAL_CRON_SECRET al host
// del atacante. Un lint de "¿tiene revoke?" habría dado VERDE en las 3 funciones
// rotas. Por eso el chequeo es que el revoke MENCIONE `anon`.
//
// ALCANCE:
//  - Solo funciones `security definer` (las `security invoker` corren con los
//    permisos del llamador; no escalan).
//  - Se excluyen las que devuelven `trigger`: PostgREST no las expone en /rpc/ y
//    Postgres rechaza invocarlas directo. Revocarlas sería ruido puro (el censo de
//    prod encontró 45 así).
//  - Corre SOLO sobre las migraciones nuevas del PR (lo decide lint-migrations.mjs);
//    las históricas ya están en prod y son inmutables.
//
// FALSO POSITIVO CONOCIDO: un `create or replace` de una función ya existente
// preserva su ACL, así que re-revocar no es estrictamente necesario. La regla lo
// exige igual —es barato y explícito— y se silencia con el pragma:
//   -- lint:secdef-allow <nombre> — <motivo>
import { preprocess } from './dml-lint.mjs';

// `create [or replace] function [public.]nombre(`
const FN_RE = /\bcreate\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_][\w]*)\s*\(/gi;

/** Pragmas de allow, leídos del RAW (antes de que preprocess borre comentarios). */
export function extractSecdefPragmas(raw) {
  const re = /--\s*lint:secdef-allow\s+([a-z_][\w]*)/gi;
  const out = new Set();
  let m;
  while ((m = re.exec(raw)) !== null) out.add(m[1].toLowerCase());
  return out;
}

/**
 * Header de la función: desde el `create ... function nombre(` hasta el inicio del
 * cuerpo (`as $tag$`) o el próximo `create`, lo que venga primero. Ahí viven
 * `returns`, `language` y `security definer` — el cuerpo ya viene blanqueado por
 * preprocess, así que no hay riesgo de matchear texto de adentro.
 */
function headerAfter(clean, startIdx) {
  const rest = clean.slice(startIdx);
  const asIdx = rest.search(/\bas\s+\$/i);
  const nextCreate = rest.slice(1).search(/\bcreate\s+(?:or\s+replace\s+)?function\b/i);
  const ends = [asIdx, nextCreate === -1 ? -1 : nextCreate + 1].filter((i) => i !== -1);
  return ends.length ? rest.slice(0, Math.min(...ends)) : rest;
}

/** ¿Hay un `revoke ... on function <nombre>(...) ... from ... anon ...` en el archivo? */
function hasAnonRevoke(clean, name) {
  const re = new RegExp(
    String.raw`\brevoke\b[^;]*?\bon\s+function\s+(?:public\.)?${name}\s*\([^;]*?\bfrom\b[^;]*?\banon\b`,
    'is',
  );
  return re.test(clean);
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < Math.min(offset, text.length); i++) if (text[i] === '\n') line++;
  return line;
}

/**
 * Devuelve [{ line, name, snippet }] por cada función `security definer` no-trigger
 * cuyo revoke no nombra `anon`.
 */
export function findSecdefViolations(raw) {
  const clean = preprocess(raw);
  const pragmas = extractSecdefPragmas(raw);
  const out = [];
  const seen = new Set();

  FN_RE.lastIndex = 0;
  let m;
  while ((m = FN_RE.exec(clean)) !== null) {
    const name = m[1].toLowerCase();
    if (seen.has(name) || pragmas.has(name)) continue;

    const header = headerAfter(clean, m.index);
    if (!/\bsecurity\s+definer\b/i.test(header)) continue;
    if (/\breturns\s+trigger\b/i.test(header)) continue;

    seen.add(name);
    if (!hasAnonRevoke(clean, name)) {
      out.push({
        line: lineAt(clean, m.index),
        name,
        snippet: `security definer sin \`revoke ... from ... anon\` para ${name}(...)`,
      });
    }
  }
  return out;
}
