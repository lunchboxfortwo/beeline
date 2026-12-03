import type { CatalogDatabase } from './migration-steps.js';

/** Apply a text transformation only outside single-quoted SQL literals. */
export function transformUnquotedSql(sql: string, transform: (chunk: string) => string): string {
  return sql.replace(/'(?:[^']|'')*'|[^']+/g, (segment) =>
    segment.startsWith("'") ? segment : transform(segment));
}

/** True when a character can be part of a SQL identifier or keyword token. */
const isSqlWordChar = (char: string | undefined) => char !== undefined && /[A-Za-z0-9_$]/.test(char);

/** Split a SQL expression on a top-level keyword outside quotes, parens, and brackets. */
export function topLevelParts(text: string, keyword = ','): string[] {
  const parts: string[] = [];
  const upper = keyword.toUpperCase();
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) {
        if (text[index + 1] === quote) index++;
        else quote = '';
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[') {
      depth++;
      continue;
    }
    if (char === ')' || char === ']') {
      depth--;
      continue;
    }
    if (
      depth === 0 &&
      (keyword === ',' || (!isSqlWordChar(text[index - 1]) && !isSqlWordChar(text[index + upper.length]))) &&
      text.slice(index, index + upper.length).toUpperCase() === upper
    ) {
      parts.push(text.slice(start, index).trim());
      start = index + upper.length;
      index += upper.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** PostgreSQL adds an outer expression pair to a trigger's WHEN clause. */
function unwrapTriggerCondition(condition: string): string {
  let text = condition.trim();
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let quote = '';
    let wraps = true;
    for (let index = 0; index < text.length; index++) {
      const char = text[index]!;
      if (quote) {
        if (char === quote) {
          if (text[index + 1] === quote) index++;
          else quote = '';
        }
      } else if (char === "'" || char === '"') quote = char;
      else if (char === '(') depth++;
      else if (char === ')' && --depth === 0 && index !== text.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps || depth !== 0 || quote) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

/** Extract comma-separated items from a parenthesized or ROW(...) tuple expression. */
function tupleItems(expr: string): string[] | null {
  const trimmed = expr.trim().replace(/^ROW\s*(?=\()/i, '');
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  const inner = unwrapTriggerCondition(trimmed);
  if (inner === trimmed) return null;
  return topLevelParts(inner);
}

/** Normalize an atomic predicate from a trigger WHEN clause to match pg_get_triggerdef output. */
function normalizeAtomicPredicate(raw: string): string {
  // Strip only PostgreSQL's implicit ::text cast on string literals so explicit
  // type casts (for example ::numeric vs ::real) still trigger replacement.
  const uncast = transformUnquotedSql(
    raw.replace(/('(?:[^']|'')*')(?:::text\b(?!\[\]))?/gi, '$1'),
    (chunk) => chunk.replace(/\s+/g, ' '),
  ).trim();
  const distinctParts = topLevelParts(uncast, 'IS DISTINCT FROM');
  if (distinctParts.length === 2) {
    const leftItems = tupleItems(distinctParts[0]!);
    const rightItems = tupleItems(distinctParts[1]!);
    if (leftItems && rightItems && leftItems.length > 1 && leftItems.length === rightItems.length) {
      return leftItems
        .map((left, index) => normalizeAtomicPredicate(`${left} IS DISTINCT FROM ${rightItems[index]!}`))
        .join(' OR ');
    }
  }
  const anyArray = uncast.match(/^([\s\S]+?)\s*=\s*ANY\s*\(\s*ARRAY\s*\[([\s\S]*)\]\s*\)$/i);
  const notAllArray = anyArray ? null : uncast.match(/^([\s\S]+?)\s*<>\s*ALL\s*\(\s*ARRAY\s*\[([\s\S]*)\]\s*\)$/i);
  const rewritten = anyArray
    ? `${unwrapTriggerCondition(anyArray[1]!)} IN (${anyArray[2]!.trim()})`
    : notAllArray
      ? `${unwrapTriggerCondition(notAllArray[1]!)} NOT IN (${notAllArray[2]!.trim()})`
      : uncast;
  return transformUnquotedSql(rewritten, (chunk) =>
    chunk
      .replace(/\s*!=\s*/g, ' <> ')
      .replace(/\s*(<>|<=|>=|(?<![<>!:-])=(?!=))\s*/g, ' $1 ')
      .replace(/\s*([(),])\s*/g, '$1')
      .replace(/\s+/g, ' '),
  ).trim();
}

/** Normalize boolean structure shared by CHECK, index WHERE and trigger WHEN clauses. */
export function normalizePredicate(raw: string): string {
  const text = unwrapTriggerCondition(raw);
  const orParts = topLevelParts(text, 'OR');
  if (orParts.length > 1) return orParts.map(normalizePredicate).join(' OR ');
  const andParts = topLevelParts(text, 'AND');
  if (andParts.length > 1) {
    return andParts.map(part => {
      const normalized = normalizePredicate(part);
      return topLevelParts(normalized, 'OR').length > 1 ? `(${normalized})` : normalized;
    }).join(' AND ');
  }
  const negated = /^NOT\s*(\([\s\S]*\))$/i.exec(text);
  if (negated && unwrapTriggerCondition(negated[1]!) !== negated[1])
    return `NOT (${normalizePredicate(negated[1]!)})`;
  return normalizeAtomicPredicate(text);
}

// pg_get_expr adds these casts to the release's literal text and sequence defaults.
export function normalizeDefault(expr: string): string {
  return expr.trim()
    .replace(/^('(?:[^']|'')*')::text$/i, '$1')
    .replace(/^nextval\(('(?:[^']|'')*')::regclass\)$/i, 'nextval($1)');
}

export async function defaultsMatch(database: CatalogDatabase, installed: unknown, desired: string): Promise<boolean> {
  if (typeof installed !== 'string') return false;
  if (normalizeDefault(installed) === normalizeDefault(desired)) return true;
  const jsonLiteral = /^'((?:[^']|'')*)'\s*::\s*jsonb$/i;
  const left = jsonLiteral.exec(installed.trim());
  const right = jsonLiteral.exec(desired.trim());
  if (!left || !right) return false;
  const { rows } = await database.query('SELECT $1::jsonb = $2::jsonb AS matches',
    [left[1]!.replaceAll("''", "'"), right[1]!.replaceAll("''", "'")]);
  return rows[0]?.matches === true;
}
