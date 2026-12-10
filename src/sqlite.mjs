// Run synchronous work in an immediate transaction; a failed BEGIN owns nothing to roll back.
export function withImmediateTransaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Run work inside a savepoint of an already-open transaction. A failure rolls back only what this block wrote, so a
// bookkeeping write can never cost the write it accompanies; the answer is `undefined` when it did not land.
export function withSavepoint(db, name, run) {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = run();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    return undefined;
  }
}
