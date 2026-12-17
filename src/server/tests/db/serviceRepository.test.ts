import type { LabelRepository } from "@server/db/labelRepository.js";
import type { ServiceRepository } from "@server/db/serviceRepository.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceLinkType, ServiceProtocol, ServiceSource, ServiceStatus } from "@shared";

let svcRepo: ServiceRepository;
let labelRepo: LabelRepository;
let connSqlite: { close(): void };

beforeEach(async () => {
  vi.resetModules();
  process.env.DB_PATH = ":memory:";
  // Import connection first so the in-memory DB is created before the
  // repositories bind to it, then capture the sqlite handle for cleanup.
  const connMod = await import("@server/db/connection.js");

  connSqlite = connMod.sqlite;
  labelRepo = (await import("@server/db/labelRepository.js")).labelRepository;
  svcRepo = (await import("@server/db/serviceRepository.js")).serviceRepository;
});

afterEach(() => {
  try {
    // Close in-memory database so the next test gets a fresh one
    connSqlite.close();
  } catch {}
  delete process.env.DB_PATH;
});

describe("saveService / getService", () => {
  it("saves and retrieves a service", () => {
    const service = svcRepo.saveService({
      name: "web-app",
      host: "192.168.1.10",
      ports: [80, 443],
      checkPort: 80,
      source: ServiceSource.NETWORK,
    });

    expect(service.id).toBeDefined();
    expect(service.name).toBe("web-app");
    expect(service.host).toBe("192.168.1.10");
    expect(service.protocol).toBeNull();
    expect(service.ports).toEqual([80, 443]);
    expect(service.status).toBe(ServiceStatus.UNKNOWN);

    const retrieved = svcRepo.getService(service.id!);

    expect(retrieved).toMatchObject({ name: "web-app", host: "192.168.1.10" });
  });

  it("requires an existing service and rejects a missing ID", () => {
    const saved = svcRepo.saveService({
      name: "required",
      host: "host",
      source: ServiceSource.NETWORK,
    });

    expect(svcRepo.requireService(saved.id!)).toMatchObject({ id: saved.id, name: "required" });
    expect(() => svcRepo.requireService("missing")).toThrow("Service not found");
  });

  it("returns undefined for a non-existent ID", () => {
    expect(svcRepo.getService("does-not-exist")).toBeUndefined();
  });
});

describe("updateService", () => {
  it("updates name, host, and ports", () => {
    const svc = svcRepo.saveService({
      name: "old",
      host: "1.1.1.1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const updated = svcRepo.updateService(svc.id!, {
      name: "new",
      host: "2.2.2.2",
      ports: [8080],
    });

    expect(updated.name).toBe("new");
    expect(updated.host).toBe("2.2.2.2");
    expect(updated.ports).toEqual([8080]);

    // Verify the change was persisted — not just returned by the method
    const retrieved = svcRepo.getService(svc.id!);

    expect(retrieved).toMatchObject({ name: "new", host: "2.2.2.2", ports: [8080] });
  });

  it("persists and clears the optional protocol", () => {
    const svc = svcRepo.saveService({
      name: "secure",
      host: "secure.example.com",
      protocol: ServiceProtocol.HTTPS,
      source: ServiceSource.NETWORK,
    });

    expect(svcRepo.getService(svc.id!)?.protocol).toBe(ServiceProtocol.HTTPS);

    svcRepo.updateService(svc.id!, { protocol: null });

    expect(svcRepo.getService(svc.id!)?.protocol).toBeNull();
  });

  it("throws when service does not exist", () => {
    expect(() => svcRepo.updateService("nonexistent", { name: "x", host: "y", ports: [] })).toThrow(
      "Service not found",
    );
  });
});

describe("service labels", () => {
  const createLabeled = (name: string, labels: string[]) =>
    svcRepo.saveService({ name, host: "localhost", labels });

  it("batch merges current labels, deduplicates normalized labels and service IDs, and is idempotent", () => {
    const first = createLabeled("first", ["Production"]);
    const second = createLabeled("second", ["Backend"]);

    svcRepo.updateService(first.id!, { labels: ["Production", "Recently added"] });
    const result = svcRepo.assignLabels([first.id!, second.id!, first.id!], ["production", "New"]);

    expect(result).toHaveLength(2);
    expect(result[0].labels).toEqual(["New", "Production", "Recently added"]);
    expect(result[1].labels).toEqual(["Backend", "New", "Production"]);
    expect(
      svcRepo.assignLabels([first.id!, second.id!], ["NEW"]).map((service) => service.labels),
    ).toEqual(result.map((service) => service.labels));
  });

  it("rejects missing services without changing any labels", () => {
    const first = createLabeled("first", ["Existing"]);

    expect(() => svcRepo.assignLabels([first.id!, "missing"], ["New"])).toThrow(
      "Services not found: missing",
    );
    expect(svcRepo.getService(first.id!)?.labels).toEqual(["Existing"]);
    expect(labelRepo.getAll()).toEqual(["Existing"]);
  });

  it("identifies services exceeding the merged limit and leaves the entire batch unchanged", () => {
    const first = createLabeled("first", []);
    const full = createLabeled(
      "full",
      Array.from({ length: 20 }, (_, index) => `Label ${index}`),
    );

    expect(() => svcRepo.assignLabels([first.id!, full.id!], ["New"])).toThrow(
      "Label limit (20) exceeded for: full",
    );
    expect(svcRepo.getService(first.id!)?.labels).toEqual([]);
    expect(svcRepo.getService(full.id!)?.labels).toHaveLength(20);
    expect(labelRepo.getAll()).not.toContain("New");
    expect(svcRepo.assignLabels([full.id!], ["LABEL 0"])[0].labels).toHaveLength(20);
  });

  it("rolls back earlier service changes if a later write fails", () => {
    const first = createLabeled("first", ["Existing"]);
    const second = createLabeled("second", []);
    const replace = labelRepo.replaceForService.bind(labelRepo);
    const spy = vi.spyOn(labelRepo, "replaceForService").mockImplementation((id, labels) => {
      if (id === second.id) throw new Error("Write failed");

      replace(id, labels);
    });

    try {
      expect(() => svcRepo.assignLabels([first.id!, second.id!], ["New"])).toThrow("Write failed");
      expect(svcRepo.getService(first.id!)).toEqual(first);
      expect(svcRepo.getService(second.id!)).toEqual(second);
      expect(labelRepo.getAll()).toEqual(["Existing"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("saves labels and hydrates them on individual and list reads", () => {
    const service = svcRepo.saveService({
      name: "labeled",
      host: "host",
      source: ServiceSource.NETWORK,
      labels: ["Production", "Backend"],
    });

    expect(service.labels).toEqual(["Backend", "Production"]);
    expect(svcRepo.getService(service.id!)?.labels).toEqual(["Backend", "Production"]);
    expect(svcRepo.getServices().find(({ id }) => id === service.id)?.labels).toEqual([
      "Backend",
      "Production",
    ]);
    expect(labelRepo.getAll()).toEqual(["Backend", "Production"]);
  });

  it("reuses labels case-insensitively and preserves the original display name", () => {
    const first = svcRepo.saveService({
      name: "first",
      host: "first",
      source: ServiceSource.NETWORK,
      labels: ["Production"],
    });
    const second = svcRepo.saveService({
      name: "second",
      host: "second",
      source: ServiceSource.NETWORK,
      labels: ["production"],
    });

    expect(first.labels).toEqual(["Production"]);
    expect(second.labels).toEqual(["Production"]);
    expect(labelRepo.getAll()).toEqual(["Production"]);
  });

  it("preserves omitted labels, clears explicit empty labels, and removes orphans", () => {
    const service = svcRepo.saveService({
      name: "service",
      host: "host",
      source: ServiceSource.NETWORK,
      labels: ["Temporary"],
    });

    expect(svcRepo.updateService(service.id!, { name: "renamed" }).labels).toEqual(["Temporary"]);
    expect(svcRepo.updateService(service.id!, { labels: [] }).labels).toEqual([]);
    expect(labelRepo.getAll()).toEqual([]);
  });

  it("keeps shared labels until the final assigned service is deleted", () => {
    const first = svcRepo.saveService({
      name: "first",
      host: "first",
      source: ServiceSource.NETWORK,
      labels: ["Shared"],
    });
    const second = svcRepo.saveService({
      name: "second",
      host: "second",
      source: ServiceSource.NETWORK,
      labels: ["shared"],
    });

    svcRepo.deleteService(first.id!);
    expect(labelRepo.getAll()).toEqual(["Shared"]);

    svcRepo.deleteService(second.id!);
    expect(labelRepo.getAll()).toEqual([]);
  });
});

describe("updateServiceStatus", () => {
  it("reflects the new status immediately", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.updateServiceStatus(svc.id!, ServiceStatus.UP);
    expect(svcRepo.getService(svc.id!)!.status).toBe(ServiceStatus.UP);

    svcRepo.updateServiceStatus(svc.id!, ServiceStatus.DOWN);
    expect(svcRepo.getService(svc.id!)!.status).toBe(ServiceStatus.DOWN);
  });
});

describe("updateServiceMetadata", () => {
  it("merges patch without overwriting unrelated fields", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.DOCKER,
      metadata: { imageTag: "v1.0", containerName: "my-container" },
    });

    svcRepo.updateServiceMetadata(svc.id!, { hasUpdate: true, latestVersion: "v2.0" });

    const result = svcRepo.getService(svc.id!)!;

    expect(result.metadata?.imageTag).toBe("v1.0");
    expect(result.metadata?.containerName).toBe("my-container");
    expect(result.metadata?.hasUpdate).toBe(true);
    expect(result.metadata?.latestVersion).toBe("v2.0");
  });

  it.each([
    { image: "worker" },
    { imageTag: "1.1" },
    { imageDigest: "new" },
    { imageTag: undefined },
  ])("invalidates a registry result on identity change %j", (patch) => {
    const identity = { image: "web", imageTag: "1.0", imageDigest: "old" };
    const svc = svcRepo.saveService({ name: "web", host: "h", metadata: identity });
    const checked = {
      hasUpdate: true,
      currentVersion: "1.0.1",
      latestVersion: "2.0",
      latestDigest: "target",
      versionRetryAt: 1234567890,
      updateCheckedAt: "2026-08-01T00:00:00Z",
    };

    svcRepo.updateServiceMetadata(svc.id!, checked);
    svcRepo.updateServiceMetadata(svc.id!, { ...identity, containerId: "new-container" });
    expect(svcRepo.getService(svc.id!)?.metadata).toMatchObject(checked);
    svcRepo.updateServiceMetadata(svc.id!, patch);
    const metadata = svcRepo.getService(svc.id!)?.metadata;

    expect(metadata?.hasUpdate).toBe(false);
    expect(metadata).not.toHaveProperty("latestVersion");
    expect(metadata).not.toHaveProperty("currentVersion");
    expect(metadata).not.toHaveProperty("latestDigest");
    expect(metadata).not.toHaveProperty("versionRetryAt");
    expect(metadata).not.toHaveProperty("updateCheckedAt");
  });

  it("retains the resolved release after deploying the checked floating image", () => {
    const svc = svcRepo.saveService({
      name: "web",
      host: "h",
      metadata: { image: "web", imageTag: "latest", imageDigest: "old" },
    });

    svcRepo.updateServiceMetadata(svc.id, {
      hasUpdate: true,
      currentVersion: "1.0",
      latestVersion: "1.1",
      latestDigest: "new",
    });
    svcRepo.updateServiceMetadata(svc.id, { imageDigest: "new" });
    expect(svcRepo.getService(svc.id)?.metadata).toEqual({
      image: "web",
      imageTag: "latest",
      imageDigest: "new",
      currentVersion: "1.1",
      hasUpdate: false,
    });
  });

  it("is a no-op for a non-existent service", () => {
    expect(() => svcRepo.updateServiceMetadata("nonexistent", { hasUpdate: true })).not.toThrow();
  });
});

describe("deleteService", () => {
  it("removes the service so it can no longer be fetched", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.deleteService(svc.id!);
    expect(svcRepo.getService(svc.id!)).toBeUndefined();
  });
});

describe("dashboard membership", () => {
  function hierarchy() {
    return ["parent", "child", "grandchild", "other"].map(
      (name) => svcRepo.saveService({ name, host: name, source: ServiceSource.NETWORK }).id!,
    );
  }

  it("removes the complete dashboard subtree while retaining services and unrelated positions", () => {
    const [parent, child, grandchild, other] = hierarchy();

    svcRepo.saveServicePositions([
      { serviceId: grandchild, parentId: child },
      { serviceId: child, parentId: parent },
      { serviceId: parent },
      { serviceId: other },
    ]);
    svcRepo.removeServiceFromDashboard(parent);
    expect(svcRepo.getServicePositions().map((p) => p.serviceId)).toEqual([other]);
    expect(svcRepo.getServices()).toHaveLength(4);
    expect(
      svcRepo
        .getServices()
        .filter((s) => s.onDashboard)
        .map((s) => s.id),
    ).toEqual([other]);
    svcRepo.addServiceToDashboard(child);
    expect(
      svcRepo.getServicePositions().find((p) => p.serviceId === child)?.parentId,
    ).toBeUndefined();
  });

  it("rejects self-parenting, cycles, and parents without positions without partial writes", () => {
    const [parent, child, missing] = hierarchy();

    svcRepo.saveServicePositions([{ serviceId: parent }, { serviceId: child, parentId: parent }]);
    const original = svcRepo.getServicePositions();

    for (const parentId of [parent, child, missing]) {
      expect(() =>
        svcRepo.saveServicePositions([
          { serviceId: child, x: 100 },
          { serviceId: parent, parentId },
        ]),
      ).toThrow();
      expect(svcRepo.getServicePositions()).toEqual(original);
    }
  });

  it("validates the final batch hierarchy rather than update order", () => {
    const [parent, child] = hierarchy();

    svcRepo.saveServicePositions([{ serviceId: parent }, { serviceId: child, parentId: parent }]);
    svcRepo.saveServicePositions([
      { serviceId: parent, parentId: child },
      { serviceId: child, parentId: null },
    ]);
    expect(svcRepo.getServicePositions().find((p) => p.serviceId === parent)?.parentId).toBe(child);
  });

  it("saveServicePosition applies defaults and updates an existing position", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.saveServicePosition({ serviceId: svc.id! });
    expect(svcRepo.getServicePositions()).toEqual([
      { serviceId: svc.id, x: 0, y: 0, parentId: undefined, w: undefined, h: undefined },
    ]);

    svcRepo.saveServicePosition({ serviceId: svc.id!, x: 25, y: 40, w: 320, h: 180 });
    expect(svcRepo.getServicePositions()).toEqual([
      { serviceId: svc.id, x: 25, y: 40, parentId: undefined, w: 320, h: 180 },
    ]);
  });

  it("addServiceToDashboard creates a position row at (0, 0)", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.addServiceToDashboard(svc.id!);

    const positions = svcRepo.getServicePositions();

    expect(positions.some((p) => p.serviceId === svc.id)).toBe(true);
  });

  it("addServiceToDashboard is idempotent (no error on second call)", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.addServiceToDashboard(svc.id!);
    expect(() => svcRepo.addServiceToDashboard(svc.id!)).not.toThrow();
  });

  it("removeServiceFromDashboard deletes the position row", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.addServiceToDashboard(svc.id!);
    svcRepo.removeServiceFromDashboard(svc.id!);

    expect(svcRepo.getServicePositions().some((p) => p.serviceId === svc.id)).toBe(false);
  });

  it("getServices returns onDashboard:true only for dashboard members", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.addServiceToDashboard(s1.id!);

    const all = svcRepo.getServices();
    const r1 = all.find((s) => s.id === s1.id);
    const r2 = all.find((s) => s.id === s2.id);

    expect(r1?.onDashboard).toBe(true);
    expect(r2?.onDashboard).toBe(false);
  });
});

describe("links", () => {
  it("uses the communication type by default", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    const link = svcRepo.saveLink({ sourceId: s1.id!, targetId: s2.id! });

    expect(link.type).toBe(ServiceLinkType.COMMUNICATION);
  });

  it("saves and retrieves a link between two services", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const link = svcRepo.saveLink({
      sourceId: s1.id!,
      targetId: s2.id!,
      type: ServiceLinkType.COMMUNICATION,
    });

    expect(link.id).toBeDefined();
    expect(svcRepo.getLinks().some((l) => l.id === link.id)).toBe(true);
  });

  it("throws when a duplicate link is saved", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.saveLink({ sourceId: s1.id!, targetId: s2.id! });
    expect(() => svcRepo.saveLink({ sourceId: s1.id!, targetId: s2.id! })).toThrow(
      "A link between these two services already exists",
    );
  });

  it("deleteLink removes the link", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const link = svcRepo.saveLink({ sourceId: s1.id!, targetId: s2.id! });

    svcRepo.deleteLink(link.id);
    expect(svcRepo.getLinks().some((l) => l.id === link.id)).toBe(false);
  });

  it("updates link fields and normalizes cleared nullable values", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const link = svcRepo.saveLink({
      sourceId: s1.id!,
      targetId: s2.id!,
      label: "old",
      description: "old description",
      targetPort: 80,
      protocol: ServiceProtocol.HTTP,
    });

    const updated = svcRepo.updateLink(link.id, {
      label: null,
      description: null,
      targetPort: null,
      protocol: null,
      type: ServiceLinkType.DEPENDENCY,
    });

    expect(updated).toMatchObject({
      type: ServiceLinkType.DEPENDENCY,
      label: undefined,
      description: undefined,
      targetPort: undefined,
      protocol: null,
    });
  });

  it("throws when updating a missing link", () => {
    expect(() => svcRepo.updateLink("missing", { label: "new" })).toThrow("Link not found");
  });

  it("getLinksForService returns only the service's own links", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s3 = svcRepo.saveService({
      name: "c",
      host: "h3",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.saveLink({ sourceId: s1.id!, targetId: s2.id! });
    svcRepo.saveLink({ sourceId: s2.id!, targetId: s3.id! });

    const forS1 = svcRepo.getLinksForService(s1.id!);
    const forS3 = svcRepo.getLinksForService(s3.id!);

    expect(forS1).toHaveLength(1);
    expect(forS1[0].sourceId).toBe(s1.id);
    expect(forS3).toHaveLength(1);
    expect(forS3[0].targetId).toBe(s3.id);
  });
});

describe("getServiceStatuses", () => {
  it("returns id, status, and metadata for all services", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.DOCKER,
      metadata: { imageTag: "v1.0" },
    });

    svcRepo.updateServiceMetadata(svc.id!, { hasUpdate: true, latestVersion: "v2.0" });

    svcRepo.updateServiceStatus(svc.id!, ServiceStatus.UP);

    const [status] = svcRepo.getServiceStatuses();

    expect(status.id).toBe(svc.id);
    expect(status.status).toBe(ServiceStatus.UP);
    expect(status.metadata?.imageTag).toBe("v1.0");
    expect(status.metadata?.hasUpdate).toBe(true);
    expect(status.metadata?.latestVersion).toBe("v2.0");
  });

  it("projects only status-relevant metadata", () => {
    const svc = svcRepo.saveService({
      name: "s",
      host: "h",
      ports: [],
      source: ServiceSource.DOCKER,
      metadata: {
        containerId: "container-id",
        imageTag: "v1",
      },
    });

    const update = {
      hasUpdate: true,
      currentVersion: "v1.1",
      latestVersion: "v1.2",
      latestDigest: "sha256:new",
    };

    svcRepo.updateServiceMetadata(svc.id!, update);

    const [status] = svcRepo.getServiceStatuses();

    expect(status.metadata).toEqual({ imageTag: "v1", ...update });
    expect(status.metadata).not.toHaveProperty("containerId");
  });
});

describe("getDashboardData", () => {
  it("includes only services with a position and enriches them with that position", () => {
    const s1 = svcRepo.saveService({
      name: "a",
      host: "h1",
      ports: [],
      source: ServiceSource.NETWORK,
    });
    const s2 = svcRepo.saveService({
      name: "b",
      host: "h2",
      ports: [],
      source: ServiceSource.NETWORK,
    });

    svcRepo.addServiceToDashboard(s1.id!);

    const data = svcRepo.getDashboardData();

    expect(data.services).toHaveLength(1);
    expect(data.services[0].id).toBe(s1.id);
    expect(data.services[0].position).toBeDefined();
    expect(data.services.some((s) => s.id === s2.id)).toBe(false);
  });
});
