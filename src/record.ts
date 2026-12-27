import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { privateDirectory, uuid } from "./artifacts.ts";
import { object } from "./config.ts";

const textLimit = 2048;

export interface Note {
  id: string;
  author: string;
  text: string;
}

export class SharedRecord {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  append(id: string, author: string, text: string): void {
    if (!uuid.test(id)) throw new Error("Invalid note event ID");
    if (text.length > textLimit)
      throw new RangeError(`Note exceeds ${textLimit} characters`);

    // JSON preserves embedded NULs even on Node 22's SQLite binding.
    this.#withDatabase((db) => {
      db.prepare(
        `INSERT INTO notes (id, body) VALUES (?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(id, JSON.stringify({ author, text }));
    });
  }

  read(): Note[] {
    return this.#withDatabase((db) => {
      const rows = db
        .prepare("SELECT id, body FROM notes ORDER BY seq DESC LIMIT 32")
        .all();

      return rows.reverse().map(({ id, body }) => {
        const note: unknown = JSON.parse(String(body));
        if (
          typeof id !== "string" ||
          !uuid.test(id) ||
          !object(note) ||
          typeof note.author !== "string" ||
          typeof note.text !== "string" ||
          note.text.length > textLimit
        )
          throw new Error("Invalid stored note");
        return { id, author: note.author, text: note.text };
      });
    });
  }

  #withDatabase<T>(use: (db: DatabaseSync) => T): T {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    privateDirectory(this.#root);

    const db = new DatabaseSync(join(this.#root, "record.sqlite"));
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS notes (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL
      )`);
      return use(db);
    } finally {
      db.close();
    }
  }
}
