// A small stand-in for Cloudflare D1 over Node's built-in SQLite, so the API and the
// fetch pipeline are tested against real SQL (FTS5, triggers, foreign keys) with no packages.
import { DatabaseSync } from 'node:sqlite';

class Stmt {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...params) { return new Stmt(this.db, this.sql, params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p))); }
  _run() {
    const st = this.db.sqlite.prepare(this.sql);
    const reader = /^\s*(select|with|pragma)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql);
    if (reader) {
      const rows = st.all(...this.params).map((r) => ({ ...r }));
      return { results: rows, meta: { changes: /^\s*(insert|update|delete)/i.test(this.sql) ? rows.length : 0, last_row_id: 0, size_after: this.db.size() } };
    }
    const info = st.run(...this.params);
    return { results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), size_after: this.db.size() } };
  }
  async all() { return this._run(); }
  async run() { return this._run(); }
  async first(col) { const r = this._run().results[0] || null; return r && col ? r[col] : r; }
  async raw() { return this._run().results.map((r) => Object.values(r)); }
}

export class FakeD1 {
  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON');
    this.fakeSize = null;
  }
  size() {
    if (this.fakeSize != null) return this.fakeSize;
    const p = this.sqlite.prepare('PRAGMA page_count').get();
    return Number(Object.values(p)[0]) * 4096;
  }
  prepare(sql) { return new Stmt(this, sql); }
  async batch(stmts) {
    this.sqlite.exec('BEGIN');
    try {
      const out = stmts.map((s) => s._run());
      this.sqlite.exec('COMMIT');
      return out;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }
  async exec(sql) { this.sqlite.exec(sql); return { count: 1 }; }
}
