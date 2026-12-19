import type { ServiceMetadata } from "./types.js";

export function formatImageDigest(digest: string): string {
  const start = digest.indexOf(":") + 1;

  return `${digest.slice(start, start + 12)}…`;
}

export function updateLabel(metadata?: ServiceMetadata): string | undefined {
  if (metadata?.latestVersion) return metadata.latestVersion;

  return metadata?.latestDigest ? formatImageDigest(metadata.latestDigest) : undefined;
}
