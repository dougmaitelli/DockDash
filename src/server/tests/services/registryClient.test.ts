import type { AxiosRequestConfig, AxiosStatic } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAxios = vi.hoisted(() => ({
  get: vi.fn(),
  head: vi.fn(),
}));
const mockFetchRegistryToken = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock("axios", () => ({ default: mockAxios }));
vi.mock("@server/lib/config.js", () => ({ config: { githubToken: undefined } }));

vi.mock("@server/services/registry/auth.js", () => ({
  fetchRegistryToken: mockFetchRegistryToken,
}));

const { registryClient } = await import("@server/services/registryClient.js");

describe("RegistryClient.parseImageRef", () => {
  it("expands a bare image name to Docker Hub library namespace", () => {
    const ref = registryClient.parseImageRef("nginx");

    expect(ref.registry).toBe("registry-1.docker.io");
    expect(ref.repository).toBe("library/nginx");
    expect(ref.tag).toBe("latest");
  });

  it("handles a user-scoped Docker Hub image with a tag", () => {
    const ref = registryClient.parseImageRef("user/app:v1.0");

    expect(ref.registry).toBe("registry-1.docker.io");
    expect(ref.repository).toBe("user/app");
    expect(ref.tag).toBe("v1.0");
  });

  it("handles a GHCR image", () => {
    const ref = registryClient.parseImageRef("ghcr.io/owner/repo:sha-abc");

    expect(ref.registry).toBe("ghcr.io");
    expect(ref.repository).toBe("owner/repo");
    expect(ref.tag).toBe("sha-abc");
  });

  it("handles a custom registry with explicit port", () => {
    const ref = registryClient.parseImageRef("registry.example.com:5000/myapp:latest");

    expect(ref.registry).toBe("registry.example.com:5000");
    expect(ref.repository).toBe("myapp");
    expect(ref.tag).toBe("latest");
  });

  it("strips the digest suffix and keeps the tag", () => {
    const ref = registryClient.parseImageRef("nginx:1.25@sha256:deadbeef");

    expect(ref.repository).toBe("library/nginx");
    expect(ref.tag).toBe("1.25");
  });

  it("defaults tag to 'latest' when no colon in last segment", () => {
    const ref = registryClient.parseImageRef("ghcr.io/owner/repo");

    expect(ref.tag).toBe("latest");
  });
});

describe("RegistryClient.getManifestDigest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchRegistryToken.mockResolvedValue(null);
  });
  afterEach(() => vi.clearAllMocks());

  const ref = { registry: "registry-1.docker.io", repository: "library/nginx", tag: "latest" };

  it("returns the digest from a successful HEAD response", async () => {
    mockAxios.head.mockResolvedValue({
      status: 200,
      headers: { "docker-content-digest": "sha256:abc123" },
    });

    const digest = await registryClient.getManifestDigest(ref);

    expect(digest).toBe("sha256:abc123");
    expect(mockAxios.get).not.toHaveBeenCalled();
  });

  it("falls back to GET when HEAD is not supported (throws)", async () => {
    mockAxios.head.mockRejectedValue(new Error("Method Not Allowed"));
    mockAxios.get.mockResolvedValue({
      status: 200,
      headers: { "docker-content-digest": "sha256:fallback" },
    });

    const digest = await registryClient.getManifestDigest(ref);

    expect(digest).toBe("sha256:fallback");
  });

  it("falls back to GET when HEAD returns a non-200 status", async () => {
    mockAxios.head.mockResolvedValue({ status: 405, headers: {} });
    mockAxios.get.mockResolvedValue({
      status: 200,
      headers: { "docker-content-digest": "sha256:from-get" },
    });

    const digest = await registryClient.getManifestDigest(ref);

    expect(digest).toBe("sha256:from-get");
  });

  it("rejects an oversized fallback body even with a valid digest header", async () => {
    const { default: axios } = await vi.importActual<{ default: AxiosStatic }>("axios");
    const digest = `sha256:${"b".repeat(64)}`;

    mockAxios.head.mockResolvedValue({ status: 405 });

    // Exercise the real Axios byte limit without relying on an external registry.
    for (const size of [128, 1024 * 1024 + 1]) {
      mockAxios.get.mockImplementationOnce(async (_url: string, options: AxiosRequestConfig) => {
        await axios.get(`data:application/octet-stream,${"a".repeat(size)}`, options);

        return { status: 200, headers: { "docker-content-digest": digest } };
      });
    }

    await expect(registryClient.getManifestDigest(ref)).resolves.toBe(digest);
    await expect(registryClient.getManifestDigest(ref)).resolves.toBeNull();
  });

  it("returns null when GET also returns non-200", async () => {
    mockAxios.head.mockResolvedValue({ status: 404, headers: {} });
    mockAxios.get.mockResolvedValue({ status: 404, headers: {} });

    const digest = await registryClient.getManifestDigest(ref);

    expect(digest).toBeNull();
  });

  it("returns null when successful responses omit the digest header", async () => {
    mockAxios.head.mockResolvedValue({ status: 200, headers: {} });

    await expect(registryClient.getManifestDigest(ref)).resolves.toBeNull();
    expect(mockAxios.get).not.toHaveBeenCalled();
  });

  it("adds registry authentication to manifest requests", async () => {
    mockFetchRegistryToken.mockResolvedValue("registry-token");
    mockAxios.head.mockResolvedValue({
      status: 200,
      headers: { "docker-content-digest": "sha256:secured" },
    });

    await registryClient.getManifestDigest(ref);

    expect(mockAxios.head).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer registry-token" }),
      }),
    );
  });

  it("returns null and does not throw when the request fails entirely", async () => {
    mockAxios.head.mockRejectedValue(new Error("timeout"));
    mockAxios.get.mockRejectedValue(new Error("timeout"));

    await expect(registryClient.getManifestDigest(ref)).resolves.toBeNull();
  });
});

describe("RegistryClient.resolveDigestVersions", () => {
  const running = `sha256:${"a".repeat(64)}`;
  const target = `sha256:${"a".repeat(63)}b`;
  const other = `sha256:${"a".repeat(63)}c`;

  beforeEach(() => {
    mockAxios.get.mockReset();
    mockAxios.head.mockReset();
    mockFetchRegistryToken.mockReset().mockResolvedValue(null);
  });

  it("uses full Hub manifest digests and prefers specific tags across pages", async () => {
    const ref = registryClient.parseImageRef("user/app:v3");

    mockAxios.get
      .mockResolvedValueOnce({
        status: 200,
        data: {
          count: 300,
          results: [
            { name: "v3", digest: target },
            { name: "v3.2", digest: target },
            { name: "v3.1.9", digest: running },
            { name: "v3.9.0", digest: other },
            { name: "v4.0.0", digest: target },
          ],
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        data: {
          count: 300,
          results: [
            { name: "3.2.1-alpine", digest: target },
            { name: "3.2.1", digest: target },
          ],
        },
      });

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([
        [running, "v3.1.9"],
        [target, "3.2.1"],
      ]),
    );
    expect(mockAxios.get).toHaveBeenCalledTimes(2);
    expect(mockAxios.head).not.toHaveBeenCalled();
  });

  it("accepts matching prefixed releases while preferring conventional aliases", async () => {
    const ref = registryClient.parseImageRef("user/app:v3");

    mockAxios.get.mockResolvedValueOnce({
      status: 200,
      data: {
        count: 7,
        results: [
          { name: "release-3.1.0", digest: running },
          { name: "alpine3.21", digest: target },
          { name: "release-3.2.1", digest: target },
          { name: "v3.2.1", digest: target },
          { name: "release-4.0.0", digest: running },
          { name: "release-3.9.0", digest: other },
          { name: "release-3.8.0", digest: running.slice(0, -1) },
        ],
      },
    });

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([
        [running, "release-3.1.0"],
        [target, "v3.2.1"],
      ]),
    );
  });

  it("caps optional digest scans while retaining prefixed matches", async () => {
    const ref = registryClient.parseImageRef("user/app:latest");

    mockAxios.get.mockResolvedValue({
      status: 200,
      data: { count: 1000, results: [{ name: "release-1.2.3", digest: target }] },
    });

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([[target, "release-1.2.3"]]),
    );
    expect(mockAxios.get).toHaveBeenCalledTimes(5);
  });

  it("keeps partial matches when a later page fails and ignores platform digests", async () => {
    const ref = registryClient.parseImageRef("nginx:latest");

    mockAxios.get
      .mockResolvedValueOnce({
        status: 200,
        data: {
          count: 101,
          results: [
            { name: "1.2.3", digest: other, images: [{ digest: running }] },
            { name: "latest", digest: target },
            { name: "1.2.4", digest: target },
          ],
        },
      })
      .mockRejectedValueOnce(new Error("timeout"));

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([[target, "1.2.4"]]),
    );
  });

  it("probes distinct matching-major tags on tokenless GHCR with one registry token", async () => {
    const ref = registryClient.parseImageRef("ghcr.io/owner/app:18");

    mockFetchRegistryToken.mockResolvedValueOnce("pull-token");
    mockAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { tags: ["18", "18.2.0", "18.2.0", "v18.1.0", "19.1.0", "18.0/unsafe"] },
    });
    mockAxios.head.mockImplementation(async (url: string) => ({
      status: 200,
      headers: { "docker-content-digest": url.endsWith("/18.2.0") ? target : running },
    }));

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([
        [running, "v18.1.0"],
        [target, "18.2.0"],
      ]),
    );
    expect(mockFetchRegistryToken).toHaveBeenCalledOnce();
    expect(mockAxios.head).toHaveBeenCalledTimes(2);
    expect(mockAxios.head).toHaveBeenCalledWith(
      "https://ghcr.io/v2/owner/app/manifests/18.2.0",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer pull-token" }),
      }),
    );
  });

  it("probes newer releases ahead of more than twelve older four-part tags", async () => {
    const ref = registryClient.parseImageRef("registry.example.com/app:latest");
    const older = Array.from({ length: 15 }, (_, i) => `1.0.0.${i}`);

    mockAxios.get.mockResolvedValueOnce({ status: 200, data: { tags: [...older, "3.2.1"] } });
    mockAxios.head.mockImplementation(async (url: string) => ({
      status: 200,
      headers: { "docker-content-digest": url.endsWith("/3.2.1") ? target : other },
    }));

    expect(await registryClient.resolveDigestVersions(ref, [target])).toEqual(
      new Map([[target, "3.2.1"]]),
    );
  });

  it("probes distinct releases before trying variants of the same version", async () => {
    const ref = registryClient.parseImageRef("registry.example.com/app:18");
    const variants = Array.from({ length: 15 }, (_, i) => `18.2.0-build${i}`);

    mockAxios.get.mockResolvedValueOnce({
      status: 200,
      data: {
        tags: [
          ...variants,
          "release-18.2.0",
          "18.2",
          "v18.2.0",
          "release-18.1.9",
          "release-19.0.0",
          "../18.9.0",
        ],
      },
    });
    mockAxios.head.mockImplementation(async (url: string) => ({
      status: 200,
      headers: { "docker-content-digest": url.endsWith("/release-18.1.9") ? running : target },
    }));

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([
        [running, "release-18.1.9"],
        [target, "v18.2.0"],
      ]),
    );
    expect(mockAxios.head).toHaveBeenCalledTimes(2);
  });

  it("still probes a variant when the conventional release has a different digest", async () => {
    const ref = registryClient.parseImageRef("registry.example.com/app:latest");

    mockAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { tags: ["release-1.2.3", "1.2.3"] },
    });
    mockAxios.head.mockImplementation(async (url: string) => ({
      status: 200,
      headers: { "docker-content-digest": url.endsWith("/release-1.2.3") ? target : other },
    }));

    expect(await registryClient.resolveDigestVersions(ref, [target])).toEqual(
      new Map([[target, "release-1.2.3"]]),
    );
  });

  it("bounds generic probes and never infers a release from the highest version", async () => {
    const ref = registryClient.parseImageRef("registry.example.com/app:latest");
    const tags = Array.from({ length: 100 }, (_, i) => `v1.0.${i}`);

    mockAxios.get.mockResolvedValueOnce({ status: 200, data: { tags } });
    mockAxios.head.mockImplementation(async (url: string) => ({
      status: 200,
      headers: { "docker-content-digest": url.endsWith("/v1.0.98") ? target : other },
    }));

    expect(await registryClient.resolveDigestVersions(ref, [running, target])).toEqual(
      new Map([[target, "v1.0.98"]]),
    );
    expect(mockAxios.head.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it("does not start more probes or retry with GET after cancellation", async () => {
    const ref = registryClient.parseImageRef("registry.example.com/app:latest");
    const controller = new AbortController();
    const tags = Array.from({ length: 20 }, (_, i) => `v1.0.${i}`);

    mockAxios.get.mockResolvedValueOnce({ status: 200, data: { tags } });
    mockAxios.head.mockImplementation(async () => {
      controller.abort();
      throw new Error("aborted");
    });

    await registryClient.resolveDigestVersions(ref, [target], controller.signal);
    expect(mockAxios.head).toHaveBeenCalledOnce();
    expect(mockAxios.get).toHaveBeenCalledOnce();
  });
});

describe("RegistryClient.getRepositoryTags", () => {
  beforeEach(() => vi.clearAllMocks());

  it("delegates to the generic provider for an unknown registry", async () => {
    const ref = { registry: "custom.registry.io", repository: "myapp", tag: "latest" };

    mockAxios.get.mockResolvedValue({
      status: 200,
      headers: {},
      data: { tags: ["1.0.0", "1.1.0", "latest"] },
    });

    const tags = await registryClient.getRepositoryTags(ref, "");

    expect(tags).toContain("1.0.0");
    expect(tags).toContain("1.1.0");
  });

  it("returns an empty array for a successful empty listing", async () => {
    mockAxios.get.mockResolvedValue({ status: 200, headers: {}, data: { tags: [] } });
    expect(
      await registryClient.getRepositoryTags({
        registry: "custom.registry.io",
        repository: "app",
        tag: "1.0",
      }),
    ).toEqual([]);
  });

  it.each([
    ["0.9", null],
    ["1.1", ["1.1"]],
  ])(
    "only publishes a capped listing when it contains a known update: %s",
    async (tag, expected) => {
      let page = 0;

      mockAxios.get.mockImplementation(async () => ({
        status: 200,
        data: { tags: [tag] },
        headers: { link: `</v2/app/tags/list?page=${++page}>; rel=next` },
      }));
      expect(
        await registryClient.getRepositoryTags({
          registry: "custom.registry.io",
          repository: "app",
          tag: "1.0",
        }),
      ).toEqual(expected);
      expect(mockAxios.get).toHaveBeenCalledTimes(50);
    },
  );

  it("returns null and does not throw when the provider throws", async () => {
    const ref = { registry: "failing.registry.io", repository: "app", tag: "latest" };

    mockAxios.get.mockRejectedValue(new Error("connection refused"));

    await expect(registryClient.getRepositoryTags(ref, "")).resolves.toBeNull();
  });
});
