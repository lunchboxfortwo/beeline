import type { SqlDatabase } from './database.js';
import { type CatalogDatabase, stripStatement, alreadyNoOp, alreadySatisfied, runMigrationStep, splitMigrationStatements, triggerAlreadyCurrent } from './migration-steps.js';
import { constraintAlreadyCurrent, indexAlreadyCurrent } from './migration-definitions.js';
import { createIndexConcurrently } from './database-backfill-squire-approval-expiry.js';

const indexCreate = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s+ON\b/i;

async function ddl(database: CatalogDatabase, name: string, sql: string) {
  await runMigrationStep(name, async () => {
    const statement = stripStatement(sql);
    const index = indexCreate.exec(statement);
    if (index) {
      const online = statement.replace(/^(CREATE\s+(?:UNIQUE\s+)?INDEX)(?!\s+CONCURRENTLY)/i, '$1 CONCURRENTLY');
      await createIndexConcurrently(database, index[1]!, online);
      return;
    }
    // Install CHECK/FK enforcement without scanning the hot table under the
    // ALTER lock. Validation uses PostgreSQL's weaker online lock separately.
    const constraint = /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+CONSTRAINT\s+(\w+)\s+(?:CHECK|FOREIGN\s+KEY)\b/i.exec(statement);
    if (constraint && !/\bNOT\s+VALID\b/i.test(statement)) {
      await database.query(statement.replace(/;?\s*$/, ' NOT VALID;'));
      await database.query(`ALTER TABLE ${constraint[1]} VALIDATE CONSTRAINT ${constraint[2]}`);
      return;
    }
    await database.query(sql);
  });
}

export async function installStatements(db: CatalogDatabase, name: string, statements: string[]) {
  for (let index = 0; index < statements.length; index++) {
    const statement = statements[index]!;
    if (await alreadySatisfied(db, statement) || await alreadyNoOp(db, statement)) continue;
    const next = statements[index + 1];
    if (next && (await triggerAlreadyCurrent(db, statement, next) ||
      await constraintAlreadyCurrent(db, statement, next) || await indexAlreadyCurrent(db, statement, next))) {
      index++;
      continue;
    }
    const step = statements.length === 1 ? name : `${name} ${index + 1}/${statements.length}`;
    await ddl(db, step, statement);
  }
}

export function migrationScript(database: SqlDatabase) {
  return async (name: string, sql: string, atomic = false) => {
    const statements = splitMigrationStatements(sql);
    if (!atomic) return installStatements(database, name, statements);
    // Concurrent indexes must finish outside the function/trigger transaction.
    const isIndex = (statement: string) => indexCreate.test(stripStatement(statement));
    await installStatements(database, name + ' index', statements.filter(isIndex));
    await database.transaction(db => installStatements(db, name, statements.filter(sql => !isIndex(sql))));
  };
}
