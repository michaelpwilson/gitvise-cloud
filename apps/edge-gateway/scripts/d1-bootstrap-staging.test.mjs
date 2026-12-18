import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { bootstrapSql } from './d1-bootstrap-staging.mjs';

function objectsOf(db) {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index','view','trigger') ORDER BY rowid").all();
}

test('rebuilds the structure and the ledger, and copies no other row', () => {
  const production = new DatabaseSync(':memory:');
  production.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    CREATE TABLE repos (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id));
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);
    CREATE UNIQUE INDEX users_email ON users (email);
    CREATE VIEW owners AS SELECT owner_id FROM repos;
    CREATE TRIGGER repos_touch AFTER UPDATE ON repos BEGIN UPDATE users SET email = email WHERE id = NEW.owner_id; END;
    INSERT INTO users VALUES ('u1', 'private@example.com');
    INSERT INTO d1_migrations (name, applied_at) VALUES ('0000_init.sql', '2026-01-01 00:00:00'), ('0001_it''s.sql', '2026-02-01 00:00:00');
  `);
  const ledger = [
    { name: '0000_init.sql', applied_at: '2026-01-01 00:00:00' },
    { name: '0001_more.sql', applied_at: '2026-02-01 00:00:00' },
  ];
  const sql = bootstrapSql(objectsOf(production), ledger);
  assert.equal(sql.includes('private@example.com'), false);

  const staging = new DatabaseSync(':memory:');
  staging.exec(sql);
  const names = (db) => objectsOf(db).map((row) => `${row.type}:${row.name}`).filter((key) => !key.includes('sqlite_')).sort();
  assert.deepEqual(names(staging), names(production));
  assert.equal(staging.prepare('SELECT count(*) AS n FROM users').get().n, 0);
  assert.deepEqual(staging.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((row) => row.name), ['0000_init.sql', '0001_more.sql']);
});

test('leaves out the tables SQLite and D1 keep for themselves', () => {
  const sql = bootstrapSql(
    [
      { type: 'table', name: 'd1_migrations', sql: 'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TEXT)' },
      { type: 'table', name: 'sqlite_sequence', sql: 'CREATE TABLE sqlite_sequence(name,seq)' },
      { type: 'table', name: '_cf_KV', sql: 'CREATE TABLE _cf_KV (key TEXT)' },
      { type: 'index', name: 'sqlite_autoindex_x_1', sql: null },
    ],
    [],
  );
  assert.equal(sql.includes('sqlite_sequence'), false);
  assert.equal(sql.includes('_cf_KV'), false);
});

test('creates a virtual table once and not the tables SQLite makes for it', () => {
  const production = new DatabaseSync(':memory:');
  production.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, applied_at TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(body);
  `);
  const staging = new DatabaseSync(':memory:');
  staging.exec(bootstrapSql(objectsOf(production), []));
  assert.equal(staging.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'notes_fts'").get().n, 1);
});

test('refuses a ledger entry that is not a migration file name, and a schema with no ledger', () => {
  const ledgerTable = { type: 'table', name: 'd1_migrations', sql: 'CREATE TABLE d1_migrations (id INTEGER, name TEXT, applied_at TEXT)' };
  assert.throws(() => bootstrapSql([ledgerTable], [{ name: "x'); DROP TABLE users;--", applied_at: 'now' }]), /unexpected ledger entry/);
  assert.throws(() => bootstrapSql([], []), /no d1_migrations/);
});
