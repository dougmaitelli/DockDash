export const REQUEST_TIMEOUT = 8_000;

// Accept header that prefers manifest lists (multi-arch) over single-platform manifests.
// The digest from a manifest list is the stable "pull digest" shown by `docker pull`.
export const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
].join(",");

export interface ImageRef {
  registry: string;
  repository: string;
  tag: string;
}

export interface ScanStatus {
  complete: boolean;
  failed?: boolean;
}

export interface TagScanResult extends ScanStatus {
  tags: string[];
}

export interface ManifestTag {
  name: string;
  digest?: string;
}

export interface TagPages<T> {
  firstUrl: string;
  headers: Record<string, string>;
  parsePage(
    data: unknown,
    headers: Record<string, unknown>,
    url: URL,
  ): { tags: Iterable<T>; next?: string };
}

export interface RegistryProvider {
  scanRepositoryTags(ref: ImageRef, prefix: string, signal?: AbortSignal): Promise<TagScanResult>;
  resolveDigestVersions(
    ref: ImageRef,
    digests: readonly string[],
    signal: AbortSignal,
  ): Promise<Map<string, string>>;
}
