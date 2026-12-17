import { DOCKER_LATEST_TAG } from "../lib/constants.js";
import { httpErrorSummary } from "../lib/httpRequest.js";
import { logger } from "../lib/logService.js";
import { fetchRegistryToken } from "./registry/auth.js";
import { fetchManifestDigest } from "./registry/manifest.js";
import { getProvider, Registry } from "./registry/providers.js";
import { containsUpdate } from "./registry/tagScan.js";
import type { ImageRef } from "./registry/types.js";
import { REQUEST_TIMEOUT } from "./registry/types.js";

export type { ImageRef };

export class RegistryClient {
  /**
   * Parses a full image string (e.g. "nginx:latest", "ghcr.io/user/app:v1.0")
   * into its registry, repository, and tag components.
   *
   * Docker Hub short-names are expanded:
   *   "nginx"      → DOCKER_HUB_REGISTRY / library/nginx
   *   "user/app"   → DOCKER_HUB_REGISTRY / user/app
   */
  parseImageRef(image: string): ImageRef {
    // Drop digest suffix (sha256:...)
    const withoutDigest = image.split("@")[0];

    // Split tag off the last path segment
    const segments = withoutDigest.split("/");
    const lastSegment = segments[segments.length - 1];
    const colonIdx = lastSegment.lastIndexOf(":");

    let tag = DOCKER_LATEST_TAG;

    if (colonIdx >= 0) {
      segments[segments.length - 1] = lastSegment.slice(0, colonIdx);
      tag = lastSegment.slice(colonIdx + 1);
    }

    const nameWithoutTag = segments.join("/");
    const firstSegment = segments[0];

    // A segment containing a dot or colon (port) is a registry hostname
    const isExplicitRegistry = firstSegment.includes(".") || firstSegment.includes(":");

    if (!isExplicitRegistry) {
      const repository = segments.length === 1 ? `library/${nameWithoutTag}` : nameWithoutTag;

      return { registry: Registry.DOCKER_HUB.url, repository, tag };
    }

    const registry = firstSegment;
    const repository = segments.slice(1).join("/");

    return { registry, repository, tag };
  }

  /**
   * Returns the manifest digest (e.g. "sha256:abc123") for the given image
   * ref, or null if it cannot be determined.
   */
  async getManifestDigest(ref: ImageRef, signal?: AbortSignal): Promise<string | null> {
    const token = await fetchRegistryToken(ref.registry, ref.repository, undefined, signal);

    return fetchManifestDigest(ref, token, signal);
  }

  /** Only exact manifest matches are usable, even if the scan was incomplete. */
  async resolveDigestVersions(
    ref: ImageRef,
    digests: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, string>> {
    if (!digests.length || signal?.aborted) return new Map();

    // Budget the whole optional lookup, not each page or manifest separately.
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT);
    const lookup = signal ? AbortSignal.any([signal, deadline]) : deadline;

    try {
      return await getProvider(ref.registry).resolveDigestVersions(ref, digests, lookup);
    } catch (err) {
      logger.warn(
        `Registry: failed to resolve versions for ${ref.registry}/${ref.repository} — ${httpErrorSummary(err)}`,
      );

      return new Map();
    }
  }

  /**
   * A complete lookup may be empty. A capped lookup is usable only when it
   * proves an update exists; null means unknown (failure or inconclusive cap).
   */
  async getRepositoryTags(
    ref: ImageRef,
    prefix = "",
    signal?: AbortSignal,
  ): Promise<string[] | null> {
    try {
      const result = await getProvider(ref.registry).scanRepositoryTags(ref, prefix, signal);

      if (result.failed || (!result.complete && !containsUpdate(result.tags, ref.tag))) return null;

      return result.tags;
    } catch (err) {
      logger.warn(
        `Registry: failed to fetch tags for ${ref.registry}/${ref.repository} — ${httpErrorSummary(err)}`,
      );

      return null;
    }
  }
}

export const registryClient = new RegistryClient();
