import { HttpFailureCode, HttpOperationError } from "../../lib/httpRequest.js";
import { DigestVersions } from "./digestVersions.js";
import { scanTagPages } from "./tagScan.js";
import type { ImageRef, ManifestTag, RegistryProvider, TagPages, TagScanResult } from "./types.js";

const TAGS_PER_PAGE = 100;
const DOCKER_HUB_API_BASE = "https://hub.docker.com/v2/repositories";

function hubTags(ref: ImageRef, prefix = ""): TagPages<ManifestTag> {
  // Filtering by "v" would hide valid unprefixed releases when publishers change spelling.
  const nameParam = prefix && prefix !== "v" ? `&name=${encodeURIComponent(prefix)}` : "";

  return {
    firstUrl: `${DOCKER_HUB_API_BASE}/${ref.repository}/tags?page_size=${TAGS_PER_PAGE}&ordering=last_updated${nameParam}`,
    headers: {},
    parsePage(data, _headers, url) {
      const page = data as { count: number; results: ManifestTag[] };

      if (
        !page ||
        !Number.isSafeInteger(page.count) ||
        page.count < 0 ||
        !Array.isArray(page.results) ||
        !page.results.every((tag) => typeof tag?.name === "string")
      ) {
        throw new HttpOperationError(HttpFailureCode.INVALID_RESPONSE);
      }

      const pageNumber = Number(url.searchParams.get("page") ?? 1);

      if (pageNumber * TAGS_PER_PAGE >= page.count) return { tags: page.results };

      url.searchParams.set("page", String(pageNumber + 1));

      return { tags: page.results, next: url.toString() };
    },
  };
}

export class DockerHubProvider implements RegistryProvider {
  // Hub orders by update time, not version. Stop at an available update, not necessarily the newest.
  scanRepositoryTags(ref: ImageRef, prefix: string, signal?: AbortSignal): Promise<TagScanResult> {
    return scanTagPages(hubTags(ref, prefix), ref.tag, signal);
  }

  async resolveDigestVersions(ref: ImageRef, digests: readonly string[], signal: AbortSignal) {
    const versions = new DigestVersions(ref.tag, digests);

    await versions.scan(hubTags(ref), signal);

    return versions.matches;
  }
}
