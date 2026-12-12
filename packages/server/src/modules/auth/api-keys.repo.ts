import type { Pool } from "pg";

import type { ProjectId } from "../tracing/types";

export interface NewApiKey {
  keyHash: string;
  keyPrefix: string;
}

export interface CreatedApiKey {
  projectId: ProjectId;
  /** False when the key was added to an existing project. */
  projectCreated: boolean;
}

export interface ApiKeysRepository {
  /** The project a key belongs to, or null if the key is unknown or revoked. */
  findProjectIdByKeyHash(keyHash: string): Promise<ProjectId | null>;
  /** Stores a key for `projectName`, creating the project if it does not exist. */
  createApiKey(projectName: string, key: NewApiKey): Promise<CreatedApiKey>;
}

/** Takes a Pool so integration tests can use their own database. */
export function createApiKeysRepository(pool: Pool): ApiKeysRepository {
  return {
    async findProjectIdByKeyHash(keyHash) {
      const result = await pool.query<{ project_id: ProjectId }>(
        `SELECT project_id FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL`,
        [keyHash],
      );

      return result.rows[0]?.project_id ?? null;
    },

    async createApiKey(projectName, key) {
      const client = await pool.connect();
      let brokenConnection: Error | undefined;

      try {
        await client.query("BEGIN");

        // ON CONFLICT DO NOTHING returns no row for an existing project, so
        // look it up instead. If another process is creating the same
        // project concurrently, the insert waits for it, and the SELECT
        // (a new statement) then sees its committed row.
        const inserted = await client.query<{ id: ProjectId }>(
          `INSERT INTO projects (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id`,
          [projectName],
        );
        const projectCreated = inserted.rows.length === 1;
        const projectId =
          inserted.rows[0]?.id ??
          (
            await client.query<{ id: ProjectId }>(`SELECT id FROM projects WHERE name = $1`, [
              projectName,
            ])
          ).rows[0]?.id;

        if (projectId === undefined) {
          throw new Error(`Project ${JSON.stringify(projectName)} could not be created or found`);
        }

        await client.query(
          `INSERT INTO api_keys (project_id, key_hash, key_prefix) VALUES ($1, $2, $3)`,
          [projectId, key.keyHash, key.keyPrefix],
        );
        await client.query("COMMIT");

        return { projectId, projectCreated };
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          // Destroy, rather than reuse, a connection in an unknown state.
          brokenConnection =
            rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        }
        throw error;
      } finally {
        client.release(brokenConnection);
      }
    },
  };
}
