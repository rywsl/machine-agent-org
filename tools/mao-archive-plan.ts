import type { AsyncStateDatabase, StateDatabase } from "../backend/src/state-database";

export type ArchiveRead = { sql: string; params: unknown[] };

/** Differential harness only. Both plans use the same SQLite connection,
 * serializer, scope verification, redaction and digest. Reconstruct the old
 * SELECT * for exactly the project-indexed tables and execute real SQL. */
export function archivePlan<T extends StateDatabase | AsyncStateDatabase>(
  db: T, plan: "scan" | "indexed", trace?: Map<string, ArchiveRead>,
): T {
  return new Proxy(db, {
    get(target, name) {
      if (name !== "query") return Reflect.get(target, name);
      return (sql: string) => {
        const table = /^SELECT \* FROM (delegations|delegation_\w+|performance_records)\b/.exec(sql)?.[1];
        if (!table) return target.query(sql);
        const text = plan === "scan" ? `SELECT * FROM ${table}` : sql;
        const statement = target.query(text);
        return { all(...params: unknown[]) {
          const values = plan === "scan" ? [] : params;
          trace?.set(table, { sql: text, params: values });
          return statement.all(...values);
        } };
      };
    },
  });
}
