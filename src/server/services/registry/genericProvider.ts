import { HttpFailureCode, HttpOperationError } from "../../lib/httpRequest.js";
import { fetchRegistryToken } from "./auth.js";
import type { ProbeSource } from "./digestVersions.js";
import { DigestVersions } from "./digestVersions.js";
import { nextLink } from "./linkHeader.js";
import { fetchManifestDigest } from "./manifest.js";
import { scanTagPages } from "./tagScan.js";
import type { ImageRef, RegistryProvider, TagScanResult } from "./types.js";

const TAGS_PER_PAGE = 1_000;

export class GenericRegistryProvider implements RegistryProvider {
  // The listing and all subsequent manifest requests share one pull token.
  protected async registryTags(ref: ImageRef, signal?: AbortSignal): Promise<ProbeSource> {
    const token = await fetchRegistryToken(ref.registry, ref.repository, undefined, signal);
    const headers: Record<string, string> = {};

    if (token) headers.Authorization = `Bearer ${token}`;

    return {
      firstUrl: `https://${ref.registry}/v2/${ref.repository}/tags/list?n=${TAGS_PER_PAGE}`,
      headers,
      digestFor: (tag) => fetchManifestDigest({ ...ref, tag }, token, signal),
      parsePage(data, responseHeaders) {
        const tags = (data as { tags?: unknown } | null)?.tags;

        if (
          tags !== null &&
          (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string"))
        ) {
          throw new HttpOperationError(HttpFailureCode.INVALID_RESPONSE);
        }

        return { tags: tags ?? [], next: nextLink(responseHeaders.link) };
      },
    };
  }

  async scanRepositoryTags(
    ref: ImageRef,
    _prefix: string,
    signal?: AbortSignal,
  ): Promise<TagScanResult> {
    // Registry v2 does not guarantee release ordering. Follow all Link cursors.
    return scanTagPages(await this.registryTags(ref, signal), undefined, signal);
  }

  async resolveDigestVersions(ref: ImageRef, digests: readonly string[], signal: AbortSignal) {
    const versions = new DigestVersions(ref.tag, digests);

    await versions.probe(await this.registryTags(ref, signal), signal);

    return versions.matches;
  }
}
