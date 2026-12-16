// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The SQL database behind a storage gbot opened. pi-durable's storage has no delete, so erasure removes rows through
// the database itself; this is where it finds it.
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { Storage } from "@earendil-works/pi-durable";

/** The SQL databases gbot can erase in. */
export type StorageEngine = "sqlite" | "postgres";

export interface StorageDatabase {
	readonly database: SqliteDatabase;
	readonly engine: StorageEngine;
}

const databases = new WeakMap<object, StorageDatabase>();

/** Remember the SQL database a storage is kept in, so that `Erasure` can remove rows from it. */
export function registerDatabase(storage: Storage, database: SqliteDatabase, engine: StorageEngine): void {
	databases.set(storage, { database, engine });
}

/** The SQL database of a storage that `openSqlite()` or `openPostgres()` opened. */
export function databaseOf(storage: Storage): StorageDatabase | undefined {
	return databases.get(storage);
}

/** Whether gbot can erase from this storage: one it opened itself, with `openSqlite()` or `openPostgres()`. */
export function erasable(storage: Storage): boolean {
	return databases.has(storage);
}
