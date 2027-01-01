import { DatabaseSync } from "node:sqlite";

// Connection-local only. SQLite heap_limit pragmas are process-wide, even
// across Node threads, so changing them would affect unrelated home stores.
export function openUsageStore(path: string) {
	const db = new DatabaseSync(path, {
		readOnly: true,
		timeout: 0,
		limits: { length: 4 * 1024 * 1024, sqlLength: 128 * 1024, attach: 0, vdbeOp: 100_000 },
	});
	try {
		db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA mmap_size=0; PRAGMA cache_size=-2048");
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}
