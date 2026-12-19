import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceSource, ServiceStatus } from "@shared";

const mockDb = vi.hoisted(() => ({
  getServices: vi.fn(),
  getService: vi.fn(),
  updateServiceMetadata: vi.fn(),
}));

const mockRegistryClient = vi.hoisted(() => ({
  parseImageRef: vi.fn(),
  getManifestDigest: vi.fn(),
  resolveDigestVersions: vi.fn(),
  getRepositoryTags: vi.fn(),
}));

const mockNotificationService = vi.hoisted(() => ({
  configured: true,
  notify: vi.fn().mockResolvedValue(undefined),
}));
const fetchReleaseUrl = vi.hoisted(() => vi.fn());

vi.mock("@server/services/changelogService.js", () => ({
  changelogService: { fetchReleaseUrl },
}));

vi.mock("@server/db/serviceRepository.js", () => ({ serviceRepository: mockDb }));
vi.mock("@server/services/registryClient.js", () => ({ registryClient: mockRegistryClient }));
vi.mock("@server/services/notificationService.js", () => ({
  notificationService: mockNotificationService,
}));
vi.mock("@server/i18n/index.js", () => ({ t: vi.fn((key: string) => key) }));

const { updateCheckerService } = await import("@server/services/updateCheckerService.js");

function makeDockerService(overrides: Record<string, unknown> = {}) {
  return {
    id: "svc-1",
    name: "my-app",
    host: "localhost",
    ports: [],
    source: ServiceSource.DOCKER,
    status: ServiceStatus.UP,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    metadata: {
      image: "nginx",
      imageTag: "1.25",
      imageDigest: "sha256:olddigest",
      hasUpdate: false,
    },
    ...overrides,
  };
}

describe("UpdateCheckerService.checkAllServicesForUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.getService.mockImplementation((id) =>
      mockDb.getServices().find((service: { id: string }) => service.id === id),
    );
    mockNotificationService.notify.mockResolvedValue(undefined);
    mockNotificationService.configured = true;
    fetchReleaseUrl.mockResolvedValue(undefined);
    mockRegistryClient.resolveDigestVersions.mockResolvedValue(new Map());
    // Default: parseImageRef returns a valid ref
    mockRegistryClient.parseImageRef.mockReturnValue({
      registry: "registry-1.docker.io",
      repository: "library/nginx",
      tag: "1.25",
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(["image", "imageTag", "imageDigest", "deleted"])(
    "discards a scan if the service changes: %s",
    async (field) => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockImplementationOnce(async () => {
        mockDb.getService.mockReturnValue(
          field === "deleted"
            ? undefined
            : { ...svc, metadata: { ...svc.metadata, [field]: "changed" } },
        );

        return ["1.26"];
      });
      await updateCheckerService.checkAllServicesForUpdates();
      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
      expect(mockNotificationService.notify).not.toHaveBeenCalled();
    },
  );

  describe("latest tag", () => {
    it("sets hasUpdate when the registry digest differs from the local digest", async () => {
      const svc = makeDockerService({
        metadata: {
          image: "nginx",
          imageTag: "latest",
          imageDigest: "sha256:old",
          hasUpdate: false,
        },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "latest",
      });
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({
          hasUpdate: true,
          latestDigest: "sha256:new",
          latestVersion: undefined,
        }),
      );
    });

    it("does not set hasUpdate when the digest is unchanged", async () => {
      const svc = makeDockerService({
        metadata: {
          image: "nginx",
          imageTag: "latest",
          imageDigest: "sha256:same",
          hasUpdate: false,
        },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "latest",
      });
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:same");

      await updateCheckerService.checkAllServicesForUpdates();
      expect(mockRegistryClient.resolveDigestVersions).not.toHaveBeenCalled();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: false }),
      );
      expect(mockNotificationService.notify).not.toHaveBeenCalled();
    });

    it("skips the update check when no local digest is stored (e.g. locally built image)", async () => {
      // imageDigest is undefined for images with no RepoDigests (locally built or
      // images whose registry inspect failed). The checker must skip rather than
      // falsely mark such services as having an update.
      const svc = makeDockerService({
        metadata: { image: "nginx", imageTag: "latest", imageDigest: undefined, hasUpdate: false },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "latest",
      });
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });
  });

  describe("semver tag", () => {
    beforeEach(() => {
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "registry-1.docker.io",
        repository: "library/nginx",
        tag: "1.25",
      });
    });

    it("sets hasUpdate when a newer semver tag exists", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26", "1.27"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({
          hasUpdate: true,
          latestVersion: "1.27",
          updateCheckedAt: expect.any(String),
        }),
      );
    });

    it("stores the longer tag form when semver-equal tags coexist (prefers 1.27.0 over 1.27)", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      // Registry has both short and long forms; should store the more specific one
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26", "1.27", "1.27.0"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: true, latestVersion: "1.27.0" }),
      );
    });

    it.each([
      ["0.12.0-slim", "v0.12.0-slim"],
      ["v0.12.0-slim", "0.12.0-slim"],
      ["0.12-slim", "v0.12.0-slim"],
      ["0.12.0-slim", "v0.12.0.0-slim"],
    ])("does not report equivalent tags %s → %s as updates", async (imageTag, registryTag) => {
      const svc = makeDockerService({
        metadata: { image: "nginx", imageTag, hasUpdate: true, latestVersion: registryTag },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue([registryTag]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: false }),
      );
      expect(mockNotificationService.notify).not.toHaveBeenCalled();
    });

    it("detects a newer version across a v prefix change", async () => {
      const svc = makeDockerService({
        metadata: { image: "nginx", imageTag: "0.12.0-slim", hasUpdate: false },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue([
        "v0.12.0-slim",
        "v0.13.0-slim",
        "v0.14.0-alpine",
      ]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: true, latestVersion: "v0.13.0-slim" }),
      );
    });

    it("does not set hasUpdate when already at the latest tag", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.23", "1.24", "1.25"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: false }),
      );
    });

    it("skips update check when tag cannot be parsed as semver but has no local digest", async () => {
      // Non-semver tags fall through to digest comparison; without a local digest stored,
      // there is nothing to compare against so the check is skipped entirely.
      const svc = makeDockerService({
        metadata: { image: "nginx", imageTag: "main", imageDigest: undefined, hasUpdate: false },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:newdigest");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockRegistryClient.getRepositoryTags).not.toHaveBeenCalled();
      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });

    it("skips the service when getRepositoryTags returns an empty array", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue([]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });
  });

  describe("non-semver floating tag (e.g. 'dev', 'stable')", () => {
    it("keeps the digest and both release tags, then reuses them for the same update", async () => {
      const metadata = {
        image: "owner/app",
        imageTag: "v3",
        imageDigest: `sha256:${"a".repeat(64)}`,
      };
      const target = `sha256:${"b".repeat(64)}`;
      const svc = makeDockerService({ metadata });
      const release = "https://github.com/owner/app/releases/tag/v3.2.1";

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getManifestDigest.mockResolvedValue(target);
      mockRegistryClient.resolveDigestVersions.mockResolvedValueOnce(
        new Map([
          [metadata.imageDigest, "v3.2.0"],
          [target, "v3.2.1"],
        ]),
      );
      fetchReleaseUrl.mockResolvedValue(release);

      await updateCheckerService.checkAllServicesForUpdates();

      const update = {
        hasUpdate: true,
        latestDigest: target,
        currentVersion: "v3.2.0",
        latestVersion: "v3.2.1",
      };

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining(update),
      );
      expect(fetchReleaseUrl).toHaveBeenCalledWith(svc, "v3.2.1", expect.any(AbortSignal));
      expect(mockNotificationService.notify).toHaveBeenCalledWith(
        "notifications.updateAvailable",
        `• notifications.updateEntry\n  ${release}`,
        "warning",
      );
      Object.assign(metadata, update);
      await updateCheckerService.checkAllServicesForUpdates();
      expect(mockRegistryClient.resolveDigestVersions).toHaveBeenCalledOnce();
      expect(mockDb.updateServiceMetadata).toHaveBeenLastCalledWith(
        "svc-1",
        expect.objectContaining(update),
      );
      expect(mockNotificationService.notify).toHaveBeenCalledOnce();
    });

    it.each(["neither", "current", "target"])(
      "retries only missing versions after cooldown when %s was initially found",
      async (found) => {
        vi.useFakeTimers();
        try {
          const running = "sha256:running";
          const target = "sha256:target";
          const metadata = { image: "owner/app", imageTag: "latest", imageDigest: running };
          const releases: Record<string, string> = { [running]: "1.0.0", [target]: "1.1.0" };
          const initial = new Map<string, string>();

          if (found === "current") initial.set(running, "1.0.0");

          if (found === "target") initial.set(target, "1.1.0");

          mockDb.getServices.mockReturnValue([makeDockerService({ metadata })]);
          mockRegistryClient.getManifestDigest.mockResolvedValue(target);
          mockRegistryClient.resolveDigestVersions.mockResolvedValueOnce(initial);
          const scan = async () => {
            await updateCheckerService.checkAllServicesForUpdates();
            Object.assign(metadata, mockDb.updateServiceMetadata.mock.lastCall![1]);
          };

          await scan();
          expect(metadata).toMatchObject({ hasUpdate: true, latestDigest: target });
          await vi.advanceTimersByTimeAsync(60_000);
          await scan();
          expect(mockRegistryClient.resolveDigestVersions).toHaveBeenCalledOnce();

          const missing = [target, running].filter((digest) => !initial.has(digest));

          mockRegistryClient.resolveDigestVersions.mockResolvedValueOnce(
            new Map(missing.map((digest) => [digest, releases[digest]])),
          );
          await vi.advanceTimersByTimeAsync(14 * 60_000);
          await scan();
          expect(mockRegistryClient.resolveDigestVersions.mock.lastCall![1]).toEqual(missing);
          expect(metadata).toMatchObject({
            hasUpdate: true,
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            versionRetryAt: undefined,
          });
          expect(mockNotificationService.notify).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("bypasses a previous digest's cooldown when the tag moves again", async () => {
      mockDb.getServices.mockReturnValue([
        makeDockerService({
          metadata: {
            image: "owner/app",
            imageTag: "latest",
            imageDigest: "sha256:running",
            currentVersion: "1.0.0",
            latestDigest: "sha256:previous",
            versionRetryAt: Date.now() + 60_000,
            hasUpdate: true,
          },
        }),
      ]);
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:next");
      mockRegistryClient.resolveDigestVersions.mockResolvedValueOnce(
        new Map([["sha256:next", "1.2.0"]]),
      );

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ latestDigest: "sha256:next", latestVersion: "1.2.0" }),
      );
    });

    it("drops a stale target version when the next digest has no matching tag", async () => {
      mockDb.getServices.mockReturnValue([
        makeDockerService({
          metadata: {
            image: "owner/app",
            imageTag: "18",
            imageDigest: "sha256:running",
            currentVersion: "18.1",
            latestDigest: "sha256:previous",
            latestVersion: "18.2",
            hasUpdate: true,
          },
        }),
      ]);
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({
          hasUpdate: true,
          currentVersion: "18.1",
          latestDigest: "sha256:new",
          latestVersion: undefined,
        }),
      );
    });

    it("detects an update via digest comparison when the registry digest differs", async () => {
      const svc = makeDockerService({
        metadata: {
          image: "ghcr.io/org/app",
          imageTag: "dev",
          imageDigest: "sha256:04219006c1a38fd2bb961554718c1c684e4c6442d7871619bfc1d1665288c33a",
          hasUpdate: false,
        },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "ghcr.io",
        repository: "org/app",
        tag: "dev",
      });
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:newdigest999newdigest999");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockRegistryClient.getRepositoryTags).not.toHaveBeenCalled();
      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: true }),
      );
    });

    it("does not set hasUpdate when the digest is unchanged", async () => {
      const digest = "sha256:04219006c1a38fd2bb961554718c1c684e4c6442d7871619bfc1d1665288c33a";
      const svc = makeDockerService({
        metadata: {
          image: "ghcr.io/org/app",
          imageTag: "dev",
          imageDigest: digest,
          hasUpdate: false,
        },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.parseImageRef.mockReturnValue({
        registry: "ghcr.io",
        repository: "org/app",
        tag: "dev",
      });
      mockRegistryClient.getManifestDigest.mockResolvedValue(digest);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "svc-1",
        expect.objectContaining({ hasUpdate: false }),
      );
      expect(mockNotificationService.notify).not.toHaveBeenCalled();
    });
  });

  describe("notification gating", () => {
    it("does not invent release links for digest-only updates", async () => {
      mockDb.getServices.mockReturnValue([
        makeDockerService({
          metadata: {
            image: "owner/app",
            imageTag: "latest",
            imageDigest: "sha256:old",
            hasUpdate: false,
          },
        }),
      ]);
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");

      await updateCheckerService.checkAllServicesForUpdates();

      expect(fetchReleaseUrl).not.toHaveBeenCalled();
      expect(mockNotificationService.notify).toHaveBeenCalledWith(
        "notifications.updateAvailable",
        "• notifications.updateEntry",
        "warning",
      );
    });

    it("includes each service's matching GitHub release link in a combined notification", async () => {
      const first = makeDockerService();
      const second = makeDockerService({
        id: "svc-2",
        name: "second-app",
        source: ServiceSource.KUBERNETES,
      });

      mockDb.getServices.mockReturnValue([first, second]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);
      fetchReleaseUrl.mockImplementation(
        async (service) => `https://github.com/owner/${service.name}/releases/tag/v1.26`,
      );

      await updateCheckerService.checkAllServicesForUpdates();

      expect(fetchReleaseUrl).toHaveBeenCalledWith(first, "1.26", expect.any(AbortSignal));
      expect(fetchReleaseUrl).toHaveBeenCalledWith(second, "1.26", expect.any(AbortSignal));
      expect(mockNotificationService.notify).toHaveBeenCalledWith(
        "notifications.updatesAvailable",
        "• notifications.updateEntry\n  https://github.com/owner/my-app/releases/tag/v1.26\n• notifications.updateEntry\n  https://github.com/owner/second-app/releases/tag/v1.26",
        "warning",
      );
    });

    it.each([undefined, new Error("GitHub unavailable")])(
      "still notifies when no release link is available (%s)",
      async (result) => {
        mockDb.getServices.mockReturnValue([makeDockerService()]);
        mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);

        if (result instanceof Error) fetchReleaseUrl.mockRejectedValue(result);
        else fetchReleaseUrl.mockResolvedValue(result);

        await updateCheckerService.checkAllServicesForUpdates();

        expect(mockNotificationService.notify).toHaveBeenCalledWith(
          "notifications.updateAvailable",
          "• notifications.updateEntry",
          "warning",
        );
      },
    );

    it("does not look up release links when Apprise is disabled", async () => {
      mockNotificationService.configured = false;
      mockDb.getServices.mockReturnValue([makeDockerService()]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(fetchReleaseUrl).not.toHaveBeenCalled();
    });

    it("sends a notification for a newly discovered update", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockNotificationService.notify).toHaveBeenCalledTimes(1);
    });

    it("does not send a duplicate notification when update was already known", async () => {
      const svc = makeDockerService({
        metadata: { image: "nginx", imageTag: "1.25", hasUpdate: true, latestVersion: "1.26" },
      });

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockNotificationService.notify).not.toHaveBeenCalled();
      expect(fetchReleaseUrl).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("logs the error and continues without throwing when the registry call fails", async () => {
      const svc = makeDockerService();

      mockDb.getServices.mockReturnValue([svc]);
      mockRegistryClient.getRepositoryTags.mockRejectedValue(new Error("registry timeout"));

      await expect(updateCheckerService.checkAllServicesForUpdates()).resolves.not.toThrow();
    });

    it("skips non-Docker services", async () => {
      const networkSvc = {
        id: "net-1",
        name: "proxy",
        host: "192.168.1.1",
        ports: [80],
        source: ServiceSource.NETWORK,
        status: ServiceStatus.UP,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      mockDb.getServices.mockReturnValue([networkSvc]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockRegistryClient.getRepositoryTags).not.toHaveBeenCalled();
      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });

    it("skips Docker services without complete image metadata", async () => {
      mockDb.getServices.mockReturnValue([
        makeDockerService({ metadata: { image: "nginx" } }),
        makeDockerService({ id: "svc-2", metadata: { imageTag: "latest" } }),
      ]);

      await updateCheckerService.checkAllServicesForUpdates();

      expect(mockRegistryClient.parseImageRef).not.toHaveBeenCalled();
      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });

    it("handles non-Error registry failures", async () => {
      mockDb.getServices.mockReturnValue([makeDockerService()]);
      mockRegistryClient.getRepositoryTags.mockRejectedValue("registry unavailable");

      await expect(updateCheckerService.checkAllServicesForUpdates()).resolves.toBeUndefined();
      expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    });

    it("does not reject when update notification delivery fails", async () => {
      mockDb.getServices.mockReturnValue([makeDockerService()]);
      mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.25", "1.26"]);
      mockNotificationService.notify.mockRejectedValue(new Error("notifications offline"));

      await expect(updateCheckerService.checkAllServicesForUpdates()).resolves.toBeUndefined();
    });
  });

  it("ignores tags with a different prefix or suffix", async () => {
    mockDb.getServices.mockReturnValue([
      makeDockerService({
        metadata: { image: "nginx", imageTag: "v1.25-alpine", hasUpdate: false },
      }),
    ]);
    mockRegistryClient.parseImageRef.mockReturnValue({
      registry: "registry-1.docker.io",
      repository: "library/nginx",
      tag: "v1.25-alpine",
    });
    mockRegistryClient.getRepositoryTags.mockResolvedValue([
      "cuda-1.30-alpine",
      "v1.30-bookworm",
      "invalid",
      "v1.25-alpine",
    ]);

    await updateCheckerService.checkAllServicesForUpdates();

    expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
      "svc-1",
      expect.objectContaining({ hasUpdate: false }),
    );
  });

  it("waits for collection before changing status and drops a now-stale result", async () => {
    const first = makeDockerService();
    const second = makeDockerService({ id: "second" });
    let finish!: (tags: string[]) => void;

    mockDb.getServices.mockReturnValue([first, second]);
    mockRegistryClient.getRepositoryTags.mockResolvedValueOnce(["1.26"]).mockReturnValueOnce(
      new Promise<string[]>((resolve) => {
        finish = resolve;
      }),
    );
    const check = updateCheckerService.checkAllServicesForUpdates();

    await expect.poll(() => mockRegistryClient.getRepositoryTags.mock.calls.length).toBe(2);
    expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    mockDb.getServices.mockReturnValue([second]);
    finish(["1.25"]);
    await check;
    expect(mockDb.updateServiceMetadata).toHaveBeenCalledOnce();
    expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
      "second",
      expect.objectContaining({ hasUpdate: false }),
    );
    expect(mockNotificationService.notify).not.toHaveBeenCalled();
  });

  it("publishes every detected update when the shared lookup budget expires", async () => {
    vi.useFakeTimers();
    try {
      const services = Array.from({ length: 6 }, (_, i) =>
        makeDockerService({
          id: String(i),
          metadata: { image: `app-${i}`, imageTag: "latest", imageDigest: "sha256:old" },
        }),
      );

      mockDb.getServices.mockReturnValue(services);
      mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");
      mockRegistryClient.resolveDigestVersions.mockImplementation(
        async (_ref, _digests, signal: AbortSignal) => {
          await once(signal, "abort");

          return new Map();
        },
      );

      const check = updateCheckerService.checkAllServicesForUpdates();

      await vi.advanceTimersByTimeAsync(1);
      expect(mockRegistryClient.getManifestDigest).toHaveBeenCalledTimes(6);
      expect(mockRegistryClient.resolveDigestVersions).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(30_000);
      await check;
      expect(mockRegistryClient.resolveDigestVersions).toHaveBeenCalledTimes(5);
      expect(mockDb.updateServiceMetadata).toHaveBeenCalledTimes(6);
      expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
        "5",
        expect.objectContaining({
          hasUpdate: true,
          latestDigest: "sha256:new",
          versionRetryAt: undefined,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips optional requests when detection finishes near the job deadline", async () => {
    mockDb.getServices.mockReturnValue([
      makeDockerService(),
      makeDockerService({
        id: "floating",
        metadata: { image: "app", imageTag: "latest", imageDigest: "sha256:old" },
      }),
    ]);
    mockRegistryClient.getRepositoryTags.mockResolvedValue(["1.26"]);
    mockRegistryClient.getManifestDigest.mockResolvedValue("sha256:new");

    await updateCheckerService.checkAllServicesForUpdates(undefined, performance.now() + 1000);

    expect(mockRegistryClient.resolveDigestVersions).not.toHaveBeenCalled();
    expect(fetchReleaseUrl).not.toHaveBeenCalled();
    expect(mockDb.updateServiceMetadata).toHaveBeenCalledTimes(2);
    expect(mockNotificationService.notify).toHaveBeenCalledOnce();
  });

  it("does not publish a cancelled batch or start queued lookups", async () => {
    const controller = new AbortController();

    mockDb.getServices.mockReturnValue(
      Array.from({ length: 6 }, (_, i) => makeDockerService({ id: String(i) })),
    );
    mockRegistryClient.getRepositoryTags.mockImplementation(
      async (_ref, _prefix, signal: AbortSignal) => {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));

        return ["1.26"];
      },
    );
    const check = updateCheckerService.checkAllServicesForUpdates(controller.signal);

    await expect.poll(() => mockRegistryClient.getRepositoryTags.mock.calls.length).toBe(5);
    controller.abort();
    await check;
    expect(mockRegistryClient.getRepositoryTags).toHaveBeenCalledTimes(5);
    expect(mockDb.updateServiceMetadata).not.toHaveBeenCalled();
    expect(mockNotificationService.notify).not.toHaveBeenCalled();
  });

  it("limits concurrent registry update checks", async () => {
    const services = Array.from({ length: 6 }, (_, i) =>
      makeDockerService({ id: `svc-${i}`, name: `service-${i}` }),
    );
    let active = 0;
    let maxActive = 0;
    let release: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockDb.getServices.mockReturnValue(services);
    mockRegistryClient.getRepositoryTags.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await gate;
      active--;

      return ["1.25"];
    });

    const check = updateCheckerService.checkAllServicesForUpdates();

    await expect.poll(() => active).toBe(5);
    expect(mockRegistryClient.getRepositoryTags).toHaveBeenCalledTimes(5);
    release!();
    await check;

    expect(maxActive).toBe(5);
    expect(mockRegistryClient.getRepositoryTags).toHaveBeenCalledTimes(6);
  });
});
