import { Pool, neon } from "@neondatabase/serverless";
import { drizzle as httpDrizzle, type NeonHttpDatabase } from "drizzle-orm/neon-http";
import { drizzle as tcpDrizzle } from "drizzle-orm/postgres-js";
import { drizzle as socketDrizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import postgres from "postgres";
import * as schema from "./schema";

export type Database = NeonHttpDatabase<typeof schema>;

/**
 * Creates a database client.
 *
 * - Neon URLs use HTTP by default. Push transactions use withPushDatabase.
 * - Any other PostgreSQL URL (local development, self-hosting, tests) uses
 *   postgres-js over TCP. The returned instances are query-compatible for
 *   everything this project does, hence the shared `Database` type.
 */
export function createDb(url: string): Database {
  if (isNeon(url)) return httpDrizzle(neon(url), { schema });
  return tcpDrizzle(postgres(url, { max: 5 })) as unknown as Database;
}

function isNeon(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`invalid DATABASE_URL: ${url.replace(/:[^:@]*@/, ":***@")}`);
  }

  return /\.neon\.(tech|build)$/.test(host);
}

export type PushDatabase = Database | NeonDatabase<typeof schema>;

// Neon HTTP cannot run interactive transactions. Workers must close WebSocket
// connections within the request that opened them.
export async function withPushDatabase<T>(
  url: string, db: Database, run: (client: PushDatabase) => Promise<T>,
): Promise<T> {
  if (!isNeon(url)) return run(db);
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    return await run(socketDrizzle(pool, { schema }));
  } finally {
    await pool.end();
  }
}

export * from "./schema";
