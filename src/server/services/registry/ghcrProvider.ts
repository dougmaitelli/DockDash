import { config } from "../../lib/config.js";
import { HttpFailureCode, HttpOperationError } from "../../lib/httpRequest.js";
import { logger } from "../../lib/logService.js";
import { DigestVersions } from "./digestVersions.js";
import { GenericRegistryProvider } from "./genericProvider.js";
import { scanTagPages } from "./tagScan.js";
import type { ImageRef, ManifestTag, ScanStatus, TagPages, TagScanResult } from "./types.js";

const VERSIONS_PER_PAGE = 100;

type PackageVersion = {
  name?: string;
  metadata?: { container?: { tags?: string[] } };
};

function* packageTags(versions: PackageVersion[]): Iterable<ManifestTag> {
  for (const version of versions) {
    for (const name of version.metadata?.container?.tags ?? []) {
      yield { name, digest: version.name };
    }
  }
}

const parsePage: TagPages<ManifestTag>["parsePage"] = (data, _headers, url) => {
  const versions = data as PackageVersion[];

  if (
    !Array.isArray(versions) ||
    !versions.every((version) => {
      const tags = version?.metadata?.container?.tags;

      return (
        version &&
        typeof version === "object" &&
        (tags === undefined ||
          (Array.isArray(tags) && tags.every((tag) => typeof tag === "string")))
      );
    })
  )
    throw new HttpOperationError(HttpFailureCode.INVALID_RESPONSE);

  const tags = packageTags(versions);

  if (versions.length !== VERSIONS_PER_PAGE) return { tags };

  url.searchParams.set("page", String(Number(url.searchParams.get("page")) + 1));

  return { tags, next: url.toString() };
};

export class GhcrProvider extends GenericRegistryProvider {
  /** Packages groups tags by manifest, newest builds first (not semantic version order). */
  private async scanPackages<T extends ScanStatus>(
    ref: ImageRef,
    scan: (source: TagPages<ManifestTag>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (!config.githubToken) return;

    const [owner, ...rest] = ref.repository.split("/");
    const packageName = encodeURIComponent(rest.join("/"));
    const headers = {
      Authorization: `Bearer ${config.githubToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };

    for (const ownerType of ["orgs", "users"]) {
      const result = await scan({
        firstUrl: `https://api.github.com/${ownerType}/${owner}/packages/container/${packageName}/versions?per_page=${VERSIONS_PER_PAGE}&page=1`,
        headers,
        parsePage,
      });

      if (signal?.aborted || !result.failed) return result;
    }

    logger.warn(
      `GitHub Packages API: could not resolve ${ref.repository}, falling back to registry API`,
    );
  }

  override async scanRepositoryTags(
    ref: ImageRef,
    prefix: string,
    signal?: AbortSignal,
  ): Promise<TagScanResult> {
    const result = await this.scanPackages(
      ref,
      (source) => scanTagPages(source, ref.tag, signal),
      signal,
    );

    return result ?? super.scanRepositoryTags(ref, prefix, signal);
  }

  override async resolveDigestVersions(
    ref: ImageRef,
    digests: readonly string[],
    signal: AbortSignal,
  ) {
    const versions = new DigestVersions(ref.tag, digests);
    const result = await this.scanPackages(ref, (source) => versions.scan(source, signal), signal);

    // Keep any exact matches from earlier Packages pages when falling back to Registry v2.
    if (!result && !signal.aborted) {
      await versions.probe(await this.registryTags(ref, signal), signal);
    }

    return versions.matches;
  }
}
