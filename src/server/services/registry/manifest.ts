import axios from "axios";

import { httpErrorSummary } from "../../lib/httpRequest.js";
import { logger } from "../../lib/logService.js";
import type { ImageRef } from "./types.js";
import { MANIFEST_ACCEPT, REQUEST_TIMEOUT } from "./types.js";

export async function fetchManifestDigest(
  ref: ImageRef,
  token: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;

  const url = `https://${ref.registry}/v2/${ref.repository}/manifests/${ref.tag}`;
  const headers: Record<string, string> = { Accept: MANIFEST_ACCEPT };

  if (token) headers.Authorization = `Bearer ${token}`;

  const options = {
    signal,
    headers,
    timeout: REQUEST_TIMEOUT,
    validateStatus: (status: number) => status < 500,
  };

  let response;

  try {
    response = await axios.head(url, options);
  } catch {
    // Some registries do not support HEAD.
  }

  if (response?.status !== 200) {
    if (signal?.aborted) return null;

    try {
      // Only the digest header is needed; bound even a chunked or decompressed body.
      response = await axios.get(url, {
        ...options,
        maxContentLength: 1024 * 1024,
        responseType: "arraybuffer",
      });
    } catch (err) {
      logger.warn(
        `Registry: failed to fetch manifest digest for ${ref.registry}/${ref.repository}:${ref.tag} — ${httpErrorSummary(err)}`,
      );

      return null;
    }
  }

  const digest = response.headers["docker-content-digest"];

  return response.status === 200 && typeof digest === "string" ? digest : null;
}
