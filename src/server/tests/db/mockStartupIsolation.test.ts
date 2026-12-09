import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("mock startup does not open or migrate the configured persistent database", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dockdash-isolation-"));
  const file = path.join(dir, "existing.db");

  try {
    const sqlite = new Database(file);

    migrate(drizzle(sqlite), { migrationsFolder: "drizzle" });
    // Leave the pre-upgrade update cache and mark its data migration pending.
    sqlite.exec(`DELETE FROM __drizzle_migrations WHERE created_at = (SELECT MAX(created_at) FROM __drizzle_migrations);
      INSERT INTO services(id,name,host,source,ports,status,metadata,created_at,updated_at) VALUES('probe','probe','local','docker','[]','up','{"hasUpdate":true,"latestVersion":"2.0"}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
    sqlite.close();
    const before = await fs.readFile(file);

    await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        // Exercise startup without binding a shared test port or scheduling background jobs.
        'import { Server } from "node:http"; Server.prototype.listen = function () { return this; }; await import("./src/server/mockEntry.ts"); process.exit(0);',
      ],
      {
        env: {
          ...process.env,
          DB_PATH: file,
          PORT: "3001",
          TMPDIR: dir,
          TSX_TSCONFIG_PATH: "tsconfig.server.json",
        },
        timeout: 15000,
      },
    );
    expect(await fs.readFile(file)).toEqual(before);
    expect((await fs.readdir(dir)).filter((name) => name.startsWith("existing.db"))).toEqual([
      "existing.db",
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 20000);
