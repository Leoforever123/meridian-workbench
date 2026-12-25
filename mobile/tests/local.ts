import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { Store, type SQL } from '../src/db/store';
export function local(db = new DatabaseSync(':memory:')) {
  const sql: SQL = {
    execSync: (s) => db.exec(s),
    getFirstSync: <T>(s: string, ...args: (number | string | null)[]) =>
      (db.prepare(s).get(...args) as T) ?? null,
    getAllSync: <T>(s: string, ...args: (number | string | null)[]) => db.prepare(s).all(...args) as T[],
    runSync: (s, ...args) => db.prepare(s).run(...args),
    withTransactionSync: (fn) => {
      db.exec('BEGIN');
      try {
        fn();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return new Store(sql, randomUUID);
}
