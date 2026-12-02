import { normalizePredicate } from './migration-expressions.js';
import { type CatalogDatabase, stripStatement } from './migration-steps.js';

const alter = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\w+)\s+([\s\S]+)$/i;

// Protect literal contents before folding keywords or matching expressions.
function canonicalSql(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|"(?:""|[^"])*"|[^'"]+/g, token => {
    const quote = token[0];
    if (quote === "'" || quote === '"') return quote + Buffer.from(token).toString('hex') + quote;
    return token.toLowerCase().replace(/\s+/g, ' ');
  }).trim();
}

function predicate(sql: string): string {
  const expression = sql
    .replace(/(convert_to\(\w+,\s*'[0-9a-f]+')::name\b/g, '$1')
    .replace(/(^|\(|\b(?:and|or) )\s*(octet_length\(convert_to\(\w+,\s*'[0-9a-f]+'\)\)|\b\w+) between (\d+) and (\d+)/g,
      '$1($2 >= $3 AND $2 <= $4)');
  return normalizePredicate(expression).toLowerCase();
}

function constraintDefinition(sql: string): string {
  const normalized = canonicalSql(sql).replace(/ not valid$/, '');
  const check = /^check\s*\(([\s\S]*)\)$/.exec(normalized);
  return check ? predicate(check[1]!) : normalized.replace(/\s*([(),])\s*/g, '$1');
}

export async function constraintAlreadyCurrent(database: CatalogDatabase, drop: string, add: string) {
  const before = alter.exec(stripStatement(drop));
  const after = alter.exec(stripStatement(add));
  if (!before || !after || before[1]!.toLowerCase() !== after[1]!.toLowerCase()) return false;
  const dropped = /^drop\s+constraint\s+if\s+exists\s+(\w+)$/i.exec(before[2]!);
  const added = /^add\s+constraint\s+(\w+)\s+([\s\S]+)$/i.exec(after[2]!);
  if (!dropped || !added || dropped[1]!.toLowerCase() !== added[1]!.toLowerCase()) return false;
  const { rows: [row] } = await database.query(
    `SELECT pg_get_constraintdef(oid, true) AS definition, convalidated FROM pg_constraint
     WHERE conrelid=to_regclass($2) AND conname=$1`, [dropped[1]!.toLowerCase(), before[1]!.toLowerCase()]);
  return row?.convalidated === true && typeof row.definition === 'string' &&
    constraintDefinition(row.definition) === constraintDefinition(added[2]!);
}

// Compare ordinary btree indexes. Unrecognized access methods, key expressions,
// storage parameters or included columns fall through to the original rebuild.
const simpleIndex = /^create (?<unique>unique )?index (?:concurrently )?(?:if not exists )?(?<name>\w+) on (?<table>(?:\w+\.)?\w+)(?: using btree)?\s*\((?<keys>[\w, ]+)\)(?: where (?<where>.+))?$/;
function indexParts(sql: string) {
  return simpleIndex.exec(canonicalSql(sql))?.groups;
}

function indexKeys(value: string) {
  return value.split(',').map(key => key.trim().replace(/ asc$/, '')).join(',');
}

export async function indexAlreadyCurrent(database: CatalogDatabase, drop: string, create: string) {
  const dropped = /^drop\s+index\s+(?:concurrently\s+)?if\s+exists\s+(\w+)$/i.exec(stripStatement(drop));
  if (!dropped) return false;
  const expected = indexParts(stripStatement(create));
  if (!expected || expected.name !== dropped[1]!.toLowerCase()) return false;
  const { rows: [row] } = await database.query(
    `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
     WHERE indexrelid=to_regclass($1) AND indrelid=to_regclass($2) AND indisvalid`, [expected.name, expected.table]);
  if (typeof row?.definition !== 'string') return false;
  const installed = indexParts(row.definition);
  return !!installed && expected.unique === installed.unique && indexKeys(expected.keys!) === indexKeys(installed.keys!) &&
    predicate(expected.where ?? '') === predicate(installed.where ?? '');
}
