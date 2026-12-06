// Shortcuts into SQL (docs/07 §2.4). Pure helpers, unit-tested in sql.test.ts.

import type { DbConnection } from "../../ipc/bindings/DbConnection";
import type { LocalDb } from "../../ipc/bindings/LocalDb";

/** Images the Docker view offers "Open in SQL" for (the same rule as Rust `engine_of_image`). */
export function isDatabaseImage(image: string): boolean {
  const name = (image.split("/").pop() ?? image).split(/[:@]/)[0].toLowerCase();
  return !name.includes("exporter") && /postgres|postgis|timescale|mysql|mariadb|percona/.test(name);
}

/** This computer, as a connection address. */
export const isLocalAddress = (a: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(a.trim().toLowerCase());

export function detectedConnection(db: LocalDb): Partial<DbConnection> {
  const name = db.product.startsWith("MariaDB") ? "MariaDB" : db.engine === "mysql" ? "MySQL" : "PostgreSQL";
  const defaultPort = db.engine === "mysql" ? 3306 : 5432;
  return {
    name: db.container?.split(" (")[0] ?? `${name} localhost${db.port === defaultPort ? "" : `:${db.port}`}`,
    via: "direct",
    engine: db.engine,
    address: "127.0.0.1",
    port: db.port,
    username: db.user,
    database: db.database,
    ssl_mode: "disable",
  };
}
