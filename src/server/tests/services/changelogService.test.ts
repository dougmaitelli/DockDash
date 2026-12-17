import { REQUEST_TIMEOUT } from "@server/services/registry/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Service } from "@shared";
import { ServiceSource, ServiceStatus } from "@shared";

// ── Mocks ──

const mockAxios = vi.hoisted(() => ({
  head: vi.fn(),
  get: vi.fn(),
  isAxiosError: vi.fn().mockReturnValue(false),
}));

const mockDockerClient = vi.hoisted(() => ({
  getContainer: vi.fn(),
  getImage: vi.fn(),
}));

const mockDockerService = vi.hoisted(() => ({
  resolveHost: vi.fn(),
  createDockerClientForHost: vi.fn().mockReturnValue(mockDockerClient),
}));

vi.mock("axios", () => ({ default: mockAxios }));
vi.mock("@server/services/containerRuntime/dockerRuntime.js", () => ({
  dockerRuntime: mockDockerService,
}));

const { changelogService } = await import("@server/services/changelogService.js");

// ── Helpers ──

let serviceCounter = 0;

function makeService(overrides: Partial<Service> = {}): Service {
  return {
    id: `svc-changelog-${++serviceCounter}`,
    name: "my-app",
    host: "localhost",
    ports: [],
    source: ServiceSource.DOCKER,
    status: ServiceStatus.UP,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    metadata: {
      image: "owner/my-app",
      imageTag: "v1.0.0",
      dockerHostId: "testhostid",
      containerId: "container123",
    },
    ...overrides,
  };
}

function mockGithubRelease(tagName: string) {
  return {
    tag_name: tagName,
    published_at: "2024-01-01T00:00:00Z",
    body: "## What's new\n- Feature A",
    html_url: `https://github.com/owner/repo/releases/tag/${tagName}`,
  };
}

function mockReleaseTags(...tags: string[]) {
  mockAxios.isAxiosError.mockReturnValue(true);
  mockAxios.get.mockImplementation(async (url: string) => {
    const tag = tags.find((candidate) => url.endsWith(`/releases/tags/${candidate}`));

    if (!tag) throw Object.assign(new Error("Not Found"), { response: { status: 404 } });

    return { data: mockGithubRelease(tag) };
  });
}

// ── Tests ──

describe("ChangelogService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAxios.get.mockReset();
    mockAxios.isAxiosError.mockReturnValue(false);

    // Default Docker inspection returns no OCI source label
    const containerInspect = { Image: "sha256:imageabc", Config: {} };
    const imageInspect = { Config: { Labels: {} } };

    mockDockerClient.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue(containerInspect),
    });
    mockDockerClient.getImage.mockReturnValue({ inspect: vi.fn().mockResolvedValue(imageInspect) });
    mockDockerService.resolveHost.mockReturnValue("tcp://docker-host:2375");
  });

  afterEach(() => vi.clearAllMocks());

  describe("notification release links", () => {
    it("resolves the requested update tag, including its v-prefixed variant", async () => {
      mockAxios.get
        .mockRejectedValueOnce(new Error("not found"))
        .mockResolvedValueOnce({ data: mockGithubRelease("v2.0.0") });

      await expect(changelogService.fetchReleaseUrl(makeService(), "2.0.0")).resolves.toBe(
        "https://github.com/owner/repo/releases/tag/v2.0.0",
      );
      expect(mockAxios.get).toHaveBeenLastCalledWith(
        "https://api.github.com/repos/owner/my-app/releases/tags/v2.0.0",
        expect.objectContaining({ timeout: REQUEST_TIMEOUT }),
      );
    });

    it.each([
      "-alpha",
      "-alpha2",
      "-beta.1",
      "-rc1",
      "-RC-2",
      "-preview3",
      "-pre.4",
      "-dev",
      "-nightly",
      "-snapshot",
      "-canary.1",
    ])("does not link a %s image to a stable release", async (suffix) => {
      mockReleaseTags("v3.2.0", "v3.2");

      await expect(
        changelogService.fetchReleaseUrl(makeService(), `3.2.0${suffix}`),
      ).resolves.toBeUndefined();
    });

    it("keeps the prerelease when dropping an image prefix and trailing zero", async () => {
      mockReleaseTags("v3.2.0", "v3.2-rc1");

      await expect(changelogService.fetchReleaseUrl(makeService(), "app-v3.2.0-rc1")).resolves.toBe(
        mockGithubRelease("v3.2-rc1").html_url,
      );
    });

    it("returns no link when the image repository cannot be resolved", async () => {
      await expect(
        changelogService.fetchReleaseUrl(makeService({ metadata: { image: "app" } }), "1.2"),
      ).resolves.toBeUndefined();
      expect(mockAxios.get).not.toHaveBeenCalled();
    });

    it("returns no link when GitHub has no matching release", async () => {
      mockAxios.get.mockRejectedValue(new Error("not found"));

      await expect(
        changelogService.fetchReleaseUrl(makeService(), "2.0.0"),
      ).resolves.toBeUndefined();
    });
  });

  describe("GitHub repository resolution", () => {
    it("resolves from the org.opencontainers.image.source OCI label", async () => {
      const containerInspect = { Image: "sha256:abc", Config: {} };
      const imageInspect = {
        Config: {
          Labels: { "org.opencontainers.image.source": "https://github.com/owner/my-app" },
        },
      };

      mockDockerClient.getContainer.mockReturnValue({
        inspect: vi.fn().mockResolvedValue(containerInspect),
      });
      mockDockerClient.getImage.mockReturnValue({
        inspect: vi.fn().mockResolvedValue(imageInspect),
      });

      const svc = makeService();

      // First attempt: tag "v1.0.0" → GitHub API call returns 200
      mockAxios.get.mockResolvedValueOnce({ data: mockGithubRelease("v1.0.0") });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);

      if (!result.available) throw new Error("Expected available changelog");

      expect(result.release?.version).toBe("v1.0.0");
    });

    it.each([
      ["app-server", "1.0.0", "1.2.1"],
      ["app-ui", "1.0.0-rc1", "1.2.0-rc1"],
    ])("uses linked repository notes for %s", async (pkg, imageTag, latestVersion) => {
      const svc = makeService();

      Object.assign(svc.metadata!, {
        image: `ghcr.io/current-owner/${pkg}`,
        imageTag,
        latestVersion,
        hasUpdate: true,
      });
      mockDockerClient.getImage.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: {
            Labels:
              pkg === "app-ui"
                ? { "org.opencontainers.image.source": "https://github.com/base-owner/runtime" }
                : {},
          },
        }),
      });
      mockAxios.head.mockResolvedValueOnce({
        headers: { location: `https://github.com/current-owner/app/pkgs/container/${pkg}` },
      });
      mockAxios.get.mockResolvedValueOnce({
        data: ["v1.2.1", "v1.2.0", "v1.2.0-rc1"].map(mockGithubRelease),
      });

      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: true,
        release: { version: `v${latestVersion}` },
      });
      expect(mockAxios.head).toHaveBeenCalledWith(
        `https://github.com/users/current-owner/packages/container/package/${pkg}`,
        expect.objectContaining({ maxRedirects: 0 }),
      );
      expect(mockAxios.get).toHaveBeenCalledWith(
        "https://api.github.com/repos/current-owner/app/releases",
        expect.any(Object),
      );
    });

    it.each([
      ["app-server", "1.0.0", "1.2.1"],
      ["app-ui", "1.0.0-rc1", "1.2.0-rc1"],
    ])(
      "uses build provenance for the unlinked legacy-owner/%s image",
      async (pkg, imageTag, latestVersion) => {
        const svc = makeService();

        Object.assign(svc.metadata!, {
          image: `ghcr.io/legacy-owner/${pkg}`,
          imageTag,
          latestVersion,
          hasUpdate: true,
        });
        const base = `https://ghcr.io/v2/legacy-owner/${pkg}`;
        const manifest = `sha256:${"a".repeat(64)}`;
        const layer = `sha256:${"b".repeat(64)}`;
        const predicateType = "https://slsa.dev/provenance/v1";
        const tag = `v${latestVersion}`;
        const htmlUrl = `https://github.com/current-owner/app/releases/tag/${tag}`;

        mockAxios.head.mockResolvedValueOnce({ status: 200, headers: {} });
        const responses = new Map<string, unknown>([
          [
            "https://ghcr.io/v2/",
            {
              status: 401,
              headers: { "www-authenticate": 'Bearer realm="https://ghcr.io/token"' },
            },
          ],
          ["https://ghcr.io/token", { data: { token: "pull-token" } }],
          [
            `${base}/manifests/${imageTag}`,
            {
              data: {
                manifests: [
                  {
                    digest: manifest,
                    annotations: { "vnd.docker.reference.type": "attestation-manifest" },
                  },
                ],
              },
            },
          ],
          [
            `${base}/manifests/${manifest}`,
            {
              data: {
                layers: [
                  {
                    digest: layer,
                    mediaType: "application/vnd.in-toto+json",
                    annotations: { "in-toto.io/predicate-type": predicateType },
                  },
                ],
              },
            },
          ],
          [
            `${base}/blobs/${layer}`,
            {
              data: {
                predicateType,
                predicate: {
                  buildDefinition: {
                    externalParameters: {
                      request: {
                        root: {
                          request: {
                            args: { "vcs:source": "https://github.com/legacy-owner/app" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
          [
            "https://api.github.com/repos/legacy-owner/app/releases",
            { data: [{ ...mockGithubRelease(tag), html_url: htmlUrl }] },
          ],
        ]);

        mockAxios.get.mockImplementation(async (url: string) => {
          if (!responses.has(url)) throw new Error(`Unexpected request: ${url}`);

          return responses.get(url);
        });

        await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
          available: true,
          release: { version: tag, htmlUrl },
        });
      },
    );

    it("keeps the OCI source when a GHCR package isn't publicly linked", async () => {
      const svc = makeService();

      svc.metadata!.image = "ghcr.io/owner/component";
      mockAxios.head.mockRejectedValueOnce(new Error("not found"));
      mockDockerClient.getImage.mockReturnValue({
        inspect: vi.fn().mockResolvedValue({
          Config: { Labels: { "org.opencontainers.image.source": "https://github.com/owner/app" } },
        }),
      });
      mockAxios.get.mockResolvedValueOnce({ data: mockGithubRelease("v1.0.0") });

      await changelogService.fetchReleaseUrl(svc, "v1.0.0");
      expect(mockAxios.get).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/app/releases/tags/v1.0.0",
        expect.any(Object),
      );
    });

    it("resolves from a GHCR image name when no OCI label is present", async () => {
      const svc = makeService({ metadata: { image: "ghcr.io/owner/my-app", imageTag: "v1.0.0" } });

      mockAxios.head.mockResolvedValueOnce({ headers: { location: "https://github.com/login" } });
      mockAxios.get.mockResolvedValueOnce({ data: mockGithubRelease("v1.0.0") });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);
      expect(mockAxios.get).toHaveBeenCalledWith(
        expect.stringContaining("owner/my-app"),
        expect.any(Object),
      );
    });

    it("resolves from a Docker Hub owner/image when no OCI label is present", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "v1.0.0" } });

      mockAxios.get.mockResolvedValueOnce({ data: mockGithubRelease("v1.0.0") });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);
    });

    it("returns available:false when no GitHub repo can be resolved", async () => {
      const svc = makeService({ metadata: { image: "app", imageTag: "1.2" } });

      // Bare library image — no owner/repo to try as GitHub
      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(false);

      if (result.available) throw new Error("Expected unavailable changelog");

      expect(result.reason).toContain("Could not resolve");
    });
  });

  describe("release tag variants", () => {
    it("tries the tag with a 'v' prefix when the bare tag returns 404", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "1.0.0" } });

      // Bare tag "1.0.0" → 404
      const notFound = Object.assign(new Error("Not Found"), { response: { status: 404 } });

      mockAxios.isAxiosError.mockReturnValue(true);
      mockAxios.get
        .mockRejectedValueOnce(notFound)
        .mockResolvedValueOnce({ data: mockGithubRelease("v1.0.0") });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);

      if (!result.available) throw new Error("Expected available changelog");

      expect(result.release?.version).toBe("v1.0.0");
      expect(mockAxios.get).toHaveBeenCalledTimes(2);
      // Verify the second attempt used the "v"-prefixed tag in the URL
      expect(mockAxios.get).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("/tags/v1.0.0"),
        expect.any(Object),
      );
    });

    it("falls back to the shorter form when a trailing-.0 tag returns 404 (1.4.0 → 1.4)", async () => {
      // The update checker always stores the longest available form (e.g. "1.4.0").
      // If GitHub only tags the shorter form ("1.4"), the changelog service must fall back.
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "1.4.0" } });

      const notFound = Object.assign(new Error("Not Found"), { response: { status: 404 } });

      mockAxios.isAxiosError.mockReturnValue(true);
      // Exact form "1.4.0" tried first, then "v1.4.0", then fallback "1.4" succeeds
      mockAxios.get
        .mockRejectedValueOnce(notFound)
        .mockRejectedValueOnce(notFound)
        .mockResolvedValueOnce({ data: mockGithubRelease("1.4") });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);

      if (!result.available) throw new Error("Expected available changelog");

      expect(result.release?.version).toBe("1.4");
      expect(mockAxios.get).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("/tags/1.4.0"),
        expect.any(Object),
      );
      expect(mockAxios.get).toHaveBeenCalledWith(
        expect.stringContaining("/tags/1.4"),
        expect.any(Object),
      );
    });

    it("strips trailing .0 parts iteratively: 1.2.0.0 → 1.2.0 → 1.2", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "1.2.0.0" } });

      const notFound = Object.assign(new Error("Not Found"), { response: { status: 404 } });

      mockAxios.isAxiosError.mockReturnValue(true);
      mockAxios.get
        .mockRejectedValueOnce(notFound) // "1.2.0.0"
        .mockRejectedValueOnce(notFound) // "v1.2.0.0"
        .mockRejectedValueOnce(notFound) // "1.2.0"
        .mockRejectedValueOnce(notFound) // "v1.2.0"
        .mockResolvedValueOnce({ data: mockGithubRelease("1.2") }); // final fallback

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);

      if (!result.available) throw new Error("Expected available changelog");

      expect(result.release?.version).toBe("1.2");
      expect(mockAxios.get).toHaveBeenCalledTimes(5);
    });

    it("does not show stable notes for a missing prerelease in an exact lookup", async () => {
      const svc = makeService({ metadata: { image: "owner/app", imageTag: "v3.2.0-beta" } });

      mockReleaseTags("3.2.0", "v3.2");

      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: false,
      });
    });

    it("returns available:false when all tag variants return 404", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "v2.0.0" } });

      const notFound = Object.assign(new Error("Not Found"), { response: { status: 404 } });

      mockAxios.isAxiosError.mockReturnValue(true);
      mockAxios.get.mockRejectedValue(notFound);

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(false);

      if (result.available) throw new Error("Expected unavailable changelog");

      expect(result.reason).toContain("No release found");
    });
  });

  describe("release ranges", () => {
    it("uses resolved versions, not the floating tag or digest, for release ranges", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/app",
          imageTag: "v3",
          currentVersion: "v3.0.0",
          hasUpdate: true,
          latestDigest: "sha256:new",
          latestVersion: "v3.2.0",
        },
      });

      mockAxios.get.mockResolvedValueOnce({
        data: ["v4.0.0", "v3.2.0", "v3.1.0", "v3.0.0"].map(mockGithubRelease),
      });
      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: true,
        releases: [{ version: "v3.2.0" }, { version: "v3.1.0" }],
      });
    });

    it("looks up only the matching release for a same-version digest rebuild", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/app",
          imageTag: "latest",
          imageDigest: "sha256:old",
          currentVersion: "v3.2.0",
          hasUpdate: true,
          latestDigest: "sha256:new",
          latestVersion: "v3.2.0",
        },
      });

      mockReleaseTags("v3.2.0");

      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: true,
        release: { version: "v3.2.0" },
        releases: [{ version: "v3.2.0" }],
      });
      expect(mockAxios.get).toHaveBeenCalledExactlyOnceWith(
        "https://api.github.com/repos/owner/app/releases/tags/v3.2.0",
        expect.any(Object),
      );
    });

    it.each([true, false])(
      "never substitutes a stable release for an RC target (RC present: %s)",
      async (targetPresent) => {
        const svc = makeService({
          metadata: {
            image: "owner/app",
            imageTag: "latest",
            currentVersion: "v3.0.0",
            hasUpdate: true,
            latestVersion: "app-v3.2.0-rc1",
          },
        });
        const tags = ["v3.2.0", "v3.2.0-rc2", ...(targetPresent ? ["v3.2.0-rc1"] : []), "v3.1.0"];

        mockAxios.get.mockResolvedValueOnce({ data: tags.map(mockGithubRelease) });
        const result = await changelogService.fetchChangelog(svc);

        if (!result.available) throw new Error("Expected available changelog");

        expect(result.releases.map((entry) => entry.version)).toEqual(
          targetPresent ? ["v3.2.0-rc1", "v3.1.0"] : ["v3.1.0"],
        );
        expect(result.release?.version).toBe(targetPresent ? "v3.2.0-rc1" : undefined);
      },
    );

    it("strips stable image variants and skips unrelated intermediate prereleases", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/app",
          imageTag: "3.0.0-alpine",
          latestVersion: "3.2.0-alpine",
          hasUpdate: true,
        },
      });

      mockAxios.get.mockResolvedValueOnce({
        data: [
          mockGithubRelease("v3.2"),
          mockGithubRelease("v3.2.0"),
          mockGithubRelease("v3.1.2-preview.1"),
          { ...mockGithubRelease("v3.1.1"), prerelease: true },
          mockGithubRelease("v3.1.0-rc1"),
          mockGithubRelease("v3.1.0"),
        ],
      });
      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        release: { version: "v3.2.0" },
        releases: [{ version: "v3.2.0" }, { version: "v3.1.0" }],
      });
    });

    it("shows just the target release when the running digest has no version", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/app",
          imageTag: "latest",
          hasUpdate: true,
          latestDigest: "sha256:new",
          latestVersion: "v2.1",
        },
      });

      mockAxios.get.mockResolvedValueOnce({ data: mockGithubRelease("v2.1") });
      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: true,
        release: { version: "v2.1" },
      });
      expect(mockAxios.get).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/app/releases/tags/v2.1",
        expect.any(Object),
      );
    });

    it("does not substitute the running release for an unresolved digest update", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/app",
          imageTag: "latest",
          currentVersion: "v2.0",
          hasUpdate: true,
          latestDigest: "sha256:new",
        },
      });

      await expect(changelogService.fetchChangelog(svc)).resolves.toMatchObject({
        available: false,
      });
      expect(mockAxios.get).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "keeps intermediate notes across tag conventions (target present: %s)",
      async (targetPresent) => {
        const svc = makeService({
          metadata: {
            image: "owner/proxy",
            imageTag: "v0.5.0",
            latestVersion: "3.4",
            hasUpdate: true,
          },
        });
        const tags = ["v3.4-rc1", ...(targetPresent ? ["v3.4"] : []), "v0.6.0", "v0.5.0"];

        mockAxios.get.mockResolvedValueOnce({ data: tags.map(mockGithubRelease) });
        const result = await changelogService.fetchChangelog(svc);

        if (!result.available) throw new Error("Expected available changelog");

        expect(result.releases.map((entry) => entry.version)).toEqual(
          targetPresent ? ["v3.4", "v0.6.0"] : ["v0.6.0"],
        );
        expect(result.release?.version).toBe(targetPresent ? "v3.4" : undefined);
      },
    );

    it("returns every release newer than the current version through the latest version", async () => {
      const svc = makeService({
        metadata: {
          image: "owner/my-app",
          imageTag: "v1.0.0",
          hasUpdate: true,
          latestVersion: "v1.3.0",
        },
      });

      mockAxios.get.mockResolvedValueOnce({
        data: [
          mockGithubRelease("v2.0.0"),
          mockGithubRelease("v1.3.0"),
          mockGithubRelease("v1.2.0"),
          mockGithubRelease("v1.1.0"),
          mockGithubRelease("v1.0.0"),
        ],
      });

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(true);

      if (!result.available) throw new Error("Expected available changelog");

      expect(result.releases.map((release) => release.version)).toEqual([
        "v1.3.0",
        "v1.2.0",
        "v1.1.0",
      ]);
      expect(result.release).toEqual(result.releases[0]);
      expect(mockAxios.get).toHaveBeenCalledWith(
        expect.stringMatching(/\/repos\/owner\/my-app\/releases$/),
        expect.objectContaining({ params: { per_page: 100, page: 1 }, timeout: REQUEST_TIMEOUT }),
      );
    });
  });

  describe("rate limiting", () => {
    it("returns available:false when the GitHub API returns 403 (rate limit)", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "v1.0.0" } });

      const rateLimitErr = Object.assign(new Error("Forbidden"), { response: { status: 403 } });

      mockAxios.isAxiosError.mockReturnValue(true);
      mockAxios.get.mockRejectedValue(rateLimitErr);

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(false);
    });

    it("returns available:false when the GitHub API returns 429 (rate limit)", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "v1.0.0" } });

      const rateLimitErr = Object.assign(new Error("Too Many Requests"), {
        response: { status: 429 },
      });

      mockAxios.isAxiosError.mockReturnValue(true);
      mockAxios.get.mockRejectedValue(rateLimitErr);

      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(false);
    });
  });

  describe("caching", () => {
    it("retries the range after a later page fails", async () => {
      const svc = makeService({
        metadata: { image: "owner/app", imageTag: "1.0", latestVersion: "1.2", hasUpdate: true },
      });
      const fullPage = Array.from({ length: 100 }, () => mockGithubRelease("1.2"));

      mockAxios.get
        .mockResolvedValueOnce({ data: fullPage })
        .mockRejectedValueOnce(new Error("unavailable"))
        .mockResolvedValueOnce({ data: fullPage })
        .mockResolvedValueOnce({ data: [mockGithubRelease("1.1")] });
      expect(await changelogService.fetchChangelog(svc)).toMatchObject({
        releases: [{ version: "1.2" }],
      });
      expect(await changelogService.fetchChangelog(svc)).toMatchObject({
        releases: [{ version: "1.2" }, { version: "1.1" }],
      });
      await changelogService.fetchChangelog(svc);
      expect(mockAxios.get).toHaveBeenCalledTimes(4);
    });

    it("caches a successful result so the GitHub API is only called once", async () => {
      const svc = makeService({ metadata: { image: "owner/my-app", imageTag: "v1.0.0" } });

      mockAxios.get.mockResolvedValue({ data: mockGithubRelease("v1.0.0") });

      const result1 = await changelogService.fetchChangelog(svc);
      const result2 = await changelogService.fetchChangelog(svc);

      expect(result1).toEqual(result2);
      // Only one HTTP call — the second hit the cache
      expect(mockAxios.get).toHaveBeenCalledTimes(1);
    });
  });

  describe("no image tag", () => {
    it("returns available:false when the service has no imageTag", async () => {
      const svc = makeService({ metadata: {} });
      const result = await changelogService.fetchChangelog(svc);

      expect(result.available).toBe(false);
    });
  });
});
