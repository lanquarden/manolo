import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withImmediateTransaction } from '../src/sqlite.mjs';

test('an immediate transaction commits returned values and rolls back callback errors', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
  assert.equal(withImmediateTransaction(db, () => {
    db.exec('INSERT INTO entries VALUES (1)');
    return 'receipt';
  }), 'receipt');
  const failure = new Error('write failed');
  assert.throws(() => withImmediateTransaction(db, () => {
    db.exec('INSERT INTO entries VALUES (2)');
    throw failure;
  }), error => error === failure);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('SELECT sum(id) AS total FROM entries').get().total, 1);
});

test('a failed COMMIT rolls back the transaction', t => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  t.after(() => db.close());
  db.exec(`CREATE TABLE entries (id INTEGER PRIMARY KEY,
    parent INTEGER REFERENCES entries(id) DEFERRABLE INITIALLY DEFERRED)`);
  assert.throws(() => withImmediateTransaction(db, () => db.exec('INSERT INTO entries VALUES (1, 2)')),
    /FOREIGN KEY constraint failed/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('SELECT count(*) AS total FROM entries').get().total, 0);
});

test('a failed BEGIN does not run the callback or roll back an outer transaction', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE entries (id INTEGER PRIMARY KEY); BEGIN; INSERT INTO entries VALUES (1)');
  assert.throws(() => withImmediateTransaction(db, () => assert.fail('callback ran')),
    /cannot start a transaction within a transaction/);
  assert.equal(db.isTransaction, true);
  db.exec('COMMIT');
  assert.equal(db.prepare('SELECT id FROM entries').get().id, 1);
});
