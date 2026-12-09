// Development-only mock entry point — not included in production builds.
// Sets up an in-memory database and mock Docker service before starting the server.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";

import { logger } from "./lib/logService.js";
import { overrideDockerRuntime } from "./services/containerRuntime/dockerRuntime.js";
import { setupMockDatabase } from "./services/mock/mockDatabaseService.js";
import { MOCK_CONTAINERS, MockDockerRuntime } from "./services/mock/mockDockerRuntime.js";
import { registryClient } from "./services/registryClient.js";

// Exercise the normal version checker against a deterministic, offline catalog.
registryClient.getRepositoryTags = async (ref) =>
  ref.repository === "library/nginx" ? [ref.tag, "1.26"] : [ref.tag];
registryClient.getManifestDigest = async () => null;

// Never use an operator's real stack directory for simulated edits.
const root = mkdtempSync(join(realpathSync(tmpdir()), "dockdash-mock-stacks-"));

process.once("exit", () => rmSync(root, { recursive: true, force: true }));
const file = join(root, "compose.yaml");
const services = Object.fromEntries(
  MOCK_CONTAINERS.map(({ name, image, imageTag }) => [name, { image: `${image}:${imageTag}` }]),
);

writeFileSync(file, stringify({ name: "dockdash-demo", services }));
process.env.COMPOSE_STACKS_PATH = root;
logger.info(`Mock Compose file: ${file}`);

setupMockDatabase();
overrideDockerRuntime(new MockDockerRuntime(file));
logger.info("Mock mode enabled — in-memory database seeded, MockDockerRuntime active");

await import("./index.js");
