import express from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ServiceSource } from "@shared";

const state = vi.hoisted(() => ({
  composeRoot: "",
  file: "",
  hasUpdate: true,
  target: "2.0",
  latestDigest: undefined as string | undefined,
  proven: true,
  offline: false,
  beforeWrite: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();

  return {
    ...fs,
    access: async (...args: Parameters<typeof fs.access>) => {
      state.beforeWrite();

      return fs.access(...args);
    },
  };
});
vi.mock("@server/lib/config.js", () => ({ config: state, DEFAULT_DOCKER_SOCKET: "local" }));
vi.mock("@server/db/serviceRepository.js", () => ({
  serviceRepository: {
    getService: (id: string) => ({
      id,
      source: ServiceSource.DOCKER,
      metadata: {
        containerId: id,
        dockerHostId: "local",
        image: id,
        imageTag: "1.0",
        latestVersion: state.target,
        latestDigest: state.latestDigest,
        hasUpdate: state.hasUpdate,
        updateCheckedAt: state.proven ? "2026-08-01T00:00:00Z" : undefined,
      },
    }),
  },
}));
vi.mock("@server/services/containerRuntime/dockerRuntime.js", () => ({
  dockerRuntime: {
    resolveHost: () => "local",
    getContainer: ({ id }: { id: string }) => ({
      inspect: async () => {
        if (state.offline) throw new Error("Docker offline");

        return {
          Config: {
            Image: `${id}:1.0`,
            Labels: {
              "com.docker.compose.service": id,
              "com.docker.compose.project.config_files": state.file,
            },
          },
        };
      },
    }),
  },
}));
const app = express();

app.use(express.json(), (await import("@server/routes/compose.js")).default);
const original =
  'services:\r\n  web:\r\n    image: "web:1.0" # keep\r\n  db:\r\n    image: db:1.0\r\n';
const url = (id: string) => `/services/${id}/compose`;

async function lookup(id = "web") {
  return (await request(app).get(url(id)).expect(200)).body;
}
function apply(id: string, revision: string, expectedVersion = "2.0") {
  return request(app).patch(url(id)).send({ revision, expectedVersion });
}
beforeEach(() => {
  state.composeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stacks-"));
  state.file = path.join(state.composeRoot, "compose.yml");
  state.proven = true;
  state.hasUpdate = true;
  state.target = "2.0";
  state.latestDigest = undefined;
  state.offline = false;
  state.beforeWrite.mockReset();
  fs.writeFileSync(state.file, original);
});
afterEach(() => fs.rmSync(state.composeRoot, { recursive: true, force: true }));
it("applies concurrent sibling updates from one view without losing unrelated edits", async () => {
  const [web, db] = await Promise.all([lookup(), lookup("db")]);

  fs.appendFileSync(state.file, "# new comment\r\n");
  const responses = await Promise.all([apply("web", web.revision), apply("db", db.revision)]);

  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect(fs.readFileSync(state.file, "utf8")).toBe(
    original.replaceAll(":1.0", ":2.0") + "# new comment\r\n",
  );
  expect((await lookup()).applied).toBe(true);
  await apply("web", web.revision).expect(409);
});
it("rejects a digest update even when it has a valid release tag", async () => {
  const { revision } = await lookup();

  state.latestDigest = "sha256:new";
  expect(await lookup()).toBeNull();
  await apply("web", revision).expect(409);
  expect(fs.readFileSync(state.file, "utf8")).toBe(original);
});
it("requires a current checker result, matching version and service pin", async () => {
  const { revision } = await lookup();

  await apply("web", revision, "9.0").expect(409);
  state.proven = false;
  await apply("web", revision).expect(409);
  state.proven = true;
  state.hasUpdate = false;
  await apply("web", revision).expect(409);
  state.hasUpdate = true;
  state.target = "deadbeef…";
  expect(await lookup()).toBeNull();
  state.target = "2.0";
  fs.writeFileSync(state.file, original.replace("web:1.0", "other:1.0"));
  await apply("web", revision).expect(409);
});
it("refuses to replace a file with an explicit ACL different from the directory default", async () => {
  const { revision } = await lookup();

  execFileSync("setfacl", ["-m", "u:12345:r--", state.file]);
  const acl = () => execFileSync("getfacl", ["-cpn", state.file], { encoding: "utf8" });
  const before = acl();

  expect(before).toContain("user:12345:r--");
  await apply("web", revision).expect(422);
  expect(acl()).toBe(before);
  expect(fs.readFileSync(state.file, "utf8")).toBe(original);
  expect(fs.readdirSync(state.composeRoot)).toEqual(["compose.yml"]);
});
it("refuses unexpected attributes inherited by the replacement", async () => {
  const { revision } = await lookup();

  execFileSync("setfacl", ["-m", "d:u:12345:r--", state.composeRoot]);
  await apply("web", revision).expect(422);
  expect(fs.readFileSync(state.file, "utf8")).toBe(original);
});
it("does not take over another writer's lock", async () => {
  const { revision } = await lookup();
  let lock = "";

  state.beforeWrite.mockImplementationOnce(() => {
    const name = fs.readdirSync(state.composeRoot).find((name) => name.endsWith(".lock"));

    expect(name).toBeTruthy();
    lock = path.join(state.composeRoot, name!);
  });
  await apply("web", revision).expect(200);
  fs.writeFileSync(lock, "another writer");
  const db = await lookup("db");

  await apply("db", db.revision).expect(409);
  expect(fs.readFileSync(lock, "utf8")).toBe("another writer");
  expect((await lookup("db")).applied).toBe(false);
});
it("preserves external edits made during the write and releases the lock", async () => {
  const { revision } = await lookup();

  state.beforeWrite.mockImplementationOnce(() => fs.appendFileSync(state.file, "# external\n"));
  await apply("web", revision).expect(409);
  expect(fs.readFileSync(state.file, "utf8")).toBe(original + "# external\n");
  await apply("web", revision).expect(200);
  expect(fs.readdirSync(state.composeRoot)).toEqual(["compose.yml"]);
});
it("distinguishes temporary failures from ineligible files and permits a retry", async () => {
  state.offline = true;
  await request(app).get(url("web")).expect(503);
  state.offline = false;
  expect((await lookup()).target).toBe("2.0");
});
it.each(["web:${TAG}", "web@sha256:abc", "web", "&pin web:1.0"])(
  "skips unsupported pin %s",
  async (image) => {
    fs.writeFileSync(state.file, `services:\n  web:\n    image: ${image}\n`);
    expect(await lookup()).toBeNull();
  },
);
it("refuses symlinks, overlays and paths outside the mount", async () => {
  const real = state.file;

  state.file = path.join(state.composeRoot, "link.yml");
  fs.symlinkSync(real, state.file);
  expect(await lookup()).toBeNull();
  state.file = `${real},${real}`;
  expect(await lookup()).toBeNull();
  state.file = "/outside.yml";
  expect(await lookup()).toBeNull();
});
