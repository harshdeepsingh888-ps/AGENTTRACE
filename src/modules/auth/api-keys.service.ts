import { pool } from "../../config/db";
import { ValidationError } from "../../shared/errors";
import type { ProjectId } from "../tracing/types";
import {
  generateApiKey,
  hashApiKey,
  isWellFormedApiKey,
  type GeneratedApiKey,
} from "./api-keys";
import { createApiKeysRepository, type ApiKeysRepository } from "./api-keys.repo";

export interface ApiKeysServiceDeps {
  repository: ApiKeysRepository;
  generateKey: () => GeneratedApiKey;
}

const defaultDeps: ApiKeysServiceDeps = {
  repository: createApiKeysRepository(pool),
  generateKey: () => generateApiKey(),
};

export interface IssuedApiKey {
  /** The full key. This is the only time it exists outside the client. */
  key: string;
  keyPrefix: string;
  projectId: ProjectId;
  projectCreated: boolean;
}

/** Issues a new key for `projectName`, creating the project if needed. */
export async function createApiKeyForProject(
  projectName: string,
  deps: ApiKeysServiceDeps = defaultDeps,
): Promise<IssuedApiKey> {
  const name = projectName.trim();
  if (name.length === 0) {
    throw new ValidationError("Project name must not be empty");
  }

  const generated = deps.generateKey();
  const created = await deps.repository.createApiKey(name, {
    keyHash: generated.keyHash,
    keyPrefix: generated.keyPrefix,
  });

  return { key: generated.key, keyPrefix: generated.keyPrefix, ...created };
}

/** The project `key` belongs to, or null if it is malformed, unknown or revoked. */
export async function findProjectIdByApiKey(
  key: string,
  deps: Pick<ApiKeysServiceDeps, "repository"> = defaultDeps,
): Promise<ProjectId | null> {
  if (!isWellFormedApiKey(key)) {
    return null;
  }

  return deps.repository.findProjectIdByKeyHash(hashApiKey(key));
}
