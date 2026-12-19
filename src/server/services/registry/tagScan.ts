import axios from "axios";

import { httpErrorSummary, HttpFailureCode, HttpOperationError } from "../../lib/httpRequest.js";
import { logger } from "../../lib/logService.js";
import type { ParsedTag } from "../../lib/tagParser.js";
import { TagParser } from "../../lib/tagParser.js";
import type { ManifestTag, ScanStatus, TagPages, TagScanResult } from "./types.js";
import { REQUEST_TIMEOUT } from "./types.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

const MAX_PAGES = 50;

function isUpdate(tag: string, current: ParsedTag): boolean {
  const candidate = TagParser.extractSemVer(tag);

  return (
    candidate !== null &&
    TagParser.sameFamily(candidate, current) &&
    TagParser.compareSemVer(candidate, current) > 0
  );
}

export function containsUpdate(tags: string[], runningTag: string): boolean {
  const current = TagParser.extractSemVer(runningTag);

  return current !== null && tags.some((tag) => isUpdate(tag, current));
}

/** Only recent-first providers pass a running tag to enable early exit. */
export async function scanTagPages(
  source: TagPages<string | ManifestTag>,
  runningTag?: string,
  signal?: AbortSignal,
  maxPages = MAX_PAGES,
): Promise<TagScanResult> {
  const tags = new Set<string>();
  const current = runningTag && TagParser.extractSemVer(runningTag);
  const status = await scanPages(
    source,
    maxPages,
    (page) => {
      let found = false;

      for (const entry of page) {
        const name = typeof entry === "string" ? entry : entry.name;

        tags.add(name);

        if (current && !found && isUpdate(name, current)) found = true;
      }

      return found;
    },
    signal,
  );

  return { ...status, tags: [...tags] };
}

/** The consumer returns true when further pages are unnecessary. */
export async function scanPages<T>(
  { firstUrl, headers, parsePage }: TagPages<T>,
  maxPages: number,
  consume: (page: Iterable<T>) => boolean,
  signal?: AbortSignal,
): Promise<ScanStatus> {
  const first = new URL(firstUrl);
  const validUrl = (value: string, base: string, code: HttpFailureCode) => {
    let url: URL;

    try {
      url = new URL(value, base);
    } catch {
      throw new HttpOperationError(code);
    }

    // Never forward registry credentials outside this endpoint, either through
    // pagination or redirects. Credentials/fragments in continuation URLs are invalid.
    if (
      url.origin !== first.origin ||
      url.pathname !== first.pathname ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new HttpOperationError(code);
    }

    return url.toString();
  };
  let cursor = first.toString();
  const visited = new Set<string>();

  for (let page = 1; page <= maxPages; page++) {
    try {
      logger.debug(`Registry scan: ${first.host}${first.pathname}, page ${page}`);
      let response;

      // Follow only explicitly validated redirects; Axios must not automatically
      // forward credentials before we inspect Location.
      for (let redirects = 0; ; redirects++) {
        signal?.throwIfAborted();

        if (visited.has(cursor)) throw new HttpOperationError(HttpFailureCode.PAGINATION_LOOP);

        visited.add(cursor);
        response = await axios.get(cursor, {
          headers,
          maxRedirects: 0,
          signal,
          timeout: REQUEST_TIMEOUT,
          validateStatus: (status) => status < 500,
        });

        if (!REDIRECT_STATUSES.has(response.status)) break;

        if (redirects >= MAX_REDIRECTS)
          throw new HttpOperationError(HttpFailureCode.REDIRECT_LIMIT);

        const location: unknown = response.headers?.location;

        if (typeof location !== "string" || !location.trim())
          throw new HttpOperationError(HttpFailureCode.INVALID_REDIRECT);

        cursor = validUrl(location, cursor, HttpFailureCode.UNSAFE_REDIRECT);
      }

      if (response.status !== 200)
        throw Object.assign(new Error("HTTP request failed"), { status: response.status });

      const result = parsePage(response.data, response.headers ?? {}, new URL(cursor));

      const done = consume(result.tags);

      if (!result.next || done) return { complete: !result.next };

      cursor = validUrl(result.next, cursor, HttpFailureCode.INVALID_PAGINATION_URL);
    } catch (error) {
      logger.warn(
        `Registry scan: incomplete ${first.host}${first.pathname} — ${httpErrorSummary(error)}`,
      );

      return { complete: false, failed: true };
    }
  }

  logger.debug(`Registry scan: reached ${maxPages}-page limit for ${first.host}${first.pathname}`);

  return { complete: false };
}
