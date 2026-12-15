import { Pool } from "pg";

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// When PostgreSQL restarts it closes every connection, and pg emits "error"
// for each. Unhandled, that would end the server; handled, the pool drops
// the connection and opens a new one for the next query.
pool.on("error", (error) => {
  console.error(`PostgreSQL closed an idle connection; the next query opens a new one: ${error.message}`);
});
// The pool listens only while a connection is idle. One in use fails its
// query too, and whoever sent the query reports that.
pool.on("connect", (client) => {
  client.on("error", () => undefined);
});

export async function checkDatabaseConnection(): Promise<void> {
  await pool.query("SELECT 1");
}
