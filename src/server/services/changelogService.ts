import axios from "axios";
import Docker from "dockerode";
import { aborted } from "node:util";

import type { Service } from "@shared";
import type { ChangelogRelease, ChangelogResponse } from "@shared";

import { config } from "../lib/config.js";
import { httpErrorSummary } from "../lib/httpRequest.js";
import { logger } from "../lib/logService.js";
import { TagParser } from "../lib/tagParser.js";
import { dockerRuntime } from "./containerRuntime/dockerRuntime.js";
import { ghcrProvenanceRepo } from "./registry/ghcrProvenance.js";
import { REQUEST_TIMEOUT } from "./registry/types.js";

const GITHUB_API = "https://api.github.com";
const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 50;
const OCI_SOURCE_LABEL = "org.opencontainers.image.source";
const PRERELEASE_SUFFIX =
  /(?:^|[-._])(?:alpha|beta|rc|pre(?:view)?|dev|nightly|snapshot|canary|edge|next|unstable|milestone|experimental|test|[abm](?=\d))\d*(?=$|[-._+])/i;

// In-memory cache scoped to the service, image and requested range.
const cache = new Map<string, ChangelogResponse>();

export class ChangelogService {
  private authHeaders(): Record<string, string> {
    return config.githubToken ? { Authorization: `Bearer ${config.githubToken}` } : {};
  }

  private async resolveGhcrRepo(
    owner: string,
    packageName: string,
    tag?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    // Public package pages redirect to /owner/repo/pkgs/container/name when linked.
    // The /users/ route also resolves organization-owned packages. No token is needed.
    const url = `https://github.com/users/${owner}/packages/container/package/${encodeURIComponent(packageName)}`;

    try {
      const { headers, status } = await axios.head(url, {
        signal,
        timeout: REQUEST_TIMEOUT,
        maxRedirects: 0,
        validateStatus: (status) => status === 200 || (status >= 300 && status < 400),
      });

      // A 200 is the standalone package page, not a redirect to a linked repo.
      if (status === 200 && tag)
        return await ghcrProvenanceRepo(`${owner}/${packageName}`, tag, signal);

      if (typeof headers.location !== "string") return;

      const target = new URL(headers.location, url);
      const match = /^\/([\w-]+)\/([\w.-]+)\/pkgs\/container\/([^/]+)$/.exec(target.pathname);

      if (
        target.origin === "https://github.com" &&
        match &&
        match[1].toLowerCase() === owner.toLowerCase() &&
        decodeURIComponent(match[3]) === packageName
      ) {
        return `${match[1]}/${match[2]}`;
      }
    } catch {
      // Private, unlinked or unreachable package: retain local source-label and name resolution.
    }
  }

  private async resolveGithubRepo(service: Service, signal?: AbortSignal): Promise<string | null> {
    const rawImage = service.metadata?.image;
    const ghcr = rawImage && /^ghcr\.io\/([\w-]+)\/([\w./-]+)$/.exec(rawImage);

    // A package's linked repository identifies the built image; OCI labels can be
    // inherited unchanged from a base image and point to an unrelated project.
    if (ghcr) {
      const repo = await this.resolveGhcrRepo(ghcr[1], ghcr[2], service.metadata?.imageTag, signal);

      if (signal?.aborted) return null;

      if (repo) return repo;
    }

    // Try OCI label from running container
    const dockerHostId = service.metadata?.dockerHostId;
    const resolvedHost = dockerHostId ? dockerRuntime.resolveHost(dockerHostId) : undefined;
    const containerId = service.metadata?.containerId;

    if (resolvedHost && containerId) {
      try {
        const docker: Docker = dockerRuntime.createDockerClientForHost(resolvedHost);
        const info = await docker
          .getContainer(containerId)
          .inspect(signal ? { abortSignal: signal } : {});

        signal?.throwIfAborted();
        // Dockerode image inspect has no abort option. The Docker client timeout
        // bounds the request; stop waiting immediately if the scan is cancelled.
        const inspection = docker.getImage(info.Image).inspect();
        const imageInfo = signal
          ? await Promise.race([inspection, aborted(signal, inspection)])
          : await inspection;

        if (!imageInfo) return null;

        const labels: Record<string, string> = imageInfo.Config?.Labels ?? {};
        const source = labels[OCI_SOURCE_LABEL];

        if (source) {
          const match = /github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(source);

          if (match) return match[1];

          logger.warn(
            `Changelog: "${service.name}" has OCI source label "${source}" but it is not a recognized GitHub URL`,
          );
        } else {
          logger.warn(
            `Changelog: "${service.name}" image has no ${OCI_SOURCE_LABEL} label — falling back to image name resolution`,
          );
        }
      } catch (err) {
        logger.warn(
          `Changelog: failed to inspect image for "${service.name}" — falling back to image name resolution:`,
          httpErrorSummary(err),
        );
      }
    }

    if (!rawImage) return null;

    // Strip docker.io / index.docker.io registry prefix before hub matching
    const image = rawImage.replace(/^(?:docker\.io|index\.docker\.io)\//, "");

    const ghcrMatch = /^ghcr\.io\/([^/]+\/[^/]+)/.exec(image);

    if (ghcrMatch) return ghcrMatch[1];

    // 3. Docker Hub owner/image → try as GitHub owner/repo
    const hubMatch = /^([^/]+)\/([^/:]+)$/.exec(image);

    if (hubMatch) return `${hubMatch[1]}/${hubMatch[2]}`;

    return null;
  }

  private releaseTagCandidates(tag: string): Set<string> {
    const seen = new Set<string>();
    const addWithVVariant = (t: string) => {
      seen.add(t);
      seen.add(t.startsWith("v") ? t.slice(1) : `v${t}`);
    };

    const parsed = TagParser.extractSemVer(tag);

    if (!parsed) {
      addWithVVariant(tag);

      return seen;
    }

    // Drop image-specific prefixes and variants, but never turn an RC into a stable release.
    const suffix = PRERELEASE_SUFFIX.test(parsed.suffix) ? parsed.suffix : "";
    const addVersion = (version: string) => {
      addWithVVariant(parsed.prefix + version + parsed.suffix);

      if (parsed.prefix || parsed.suffix !== suffix) addWithVVariant(version + suffix);
    };

    addVersion(parsed.version);

    // GitHub sometimes uses shorter forms: "1.2.0.0" → "1.2.0" → "1.2".
    const { parts } = parsed;

    while (parts.length > 2 && parts[parts.length - 1] === 0) {
      parts.pop();
      addVersion(parts.join("."));
    }

    return seen;
  }

  private async fetchRelease(
    repo: string,
    tag: string,
    signal?: AbortSignal,
  ): Promise<ChangelogRelease | null> {
    const headers = this.authHeaders();
    const candidates = this.releaseTagCandidates(tag);

    for (const candidate of candidates) {
      if (signal?.aborted) return null;

      try {
        const { data } = await axios.get(`${GITHUB_API}/repos/${repo}/releases/tags/${candidate}`, {
          headers,
          signal,
          timeout: REQUEST_TIMEOUT,
        });

        return {
          version: data.tag_name,
          publishedAt: data.published_at,
          body: data.body ?? "",
          htmlUrl: data.html_url,
        };
      } catch (err) {
        if (axios.isAxiosError(err)) {
          const status = err.response?.status;

          if (status === 403 || status === 429) {
            logger.warn(
              `Changelog: GitHub API rate limit hit for ${repo} (HTTP ${status}). Set GITHUB_TOKEN to increase the limit.`,
            );

            return null;
          }

          if (status !== 404) {
            logger.warn(
              `Changelog: unexpected HTTP ${status} fetching release tag "${candidate}" for ${repo} —`,
              httpErrorSummary(err),
            );
          }
        } else {
          logger.warn(
            `Changelog: error fetching release tag "${candidate}" for ${repo} — ${httpErrorSummary(err)}`,
          );
        }
        // try next candidate
      }
    }

    return null;
  }

  private toRelease(data: Record<string, unknown>): ChangelogRelease {
    return {
      version: String(data.tag_name),
      publishedAt: String(data.published_at),
      body: typeof data.body === "string" ? data.body : "",
      htmlUrl: String(data.html_url),
    };
  }

  private async fetchReleasesBetween(
    repo: string,
    currentTag: string,
    latestTag: string,
  ): Promise<{ releases: ChangelogRelease[]; complete: boolean }> {
    const current = TagParser.extractSemVer(currentTag);
    const latest = TagParser.extractSemVer(latestTag);

    // A rebuild of the same version has no intervening releases. Use exact lookup instead.
    if (!current || !latest || TagParser.compareSemVer(current, latest) >= 0) {
      return { releases: [], complete: true };
    }

    const stableTarget = !PRERELEASE_SUFFIX.test(latest.suffix);

    let complete = false;

    const releases = new Map<string, ChangelogRelease>();
    const targetTags = [...this.releaseTagCandidates(latestTag)];

    // GitHub returns releases newest first. Continue until a page is not full so ranges
    // spanning more than one API page still include every intervening release.
    for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
      try {
        const { data } = await axios.get(`${GITHUB_API}/repos/${repo}/releases`, {
          headers: this.authHeaders(),
          timeout: REQUEST_TIMEOUT,
          params: { per_page: RELEASES_PER_PAGE, page },
        });

        if (!Array.isArray(data)) break;

        const pageReleases: Record<string, unknown>[] = data;

        for (const item of pageReleases) {
          if (item.draft === true) continue;

          const tag = typeof item.tag_name === "string" ? item.tag_name : "";
          const parsed = TagParser.extractSemVer(tag);

          if (!parsed) continue;

          if (TagParser.compareSemVer(parsed, current) <= 0) continue;

          const comparison = TagParser.compareSemVer(parsed, latest);

          if (comparison > 0) continue;

          // Show one release per numeric version. At the target, prefer its exact
          // tag (or v-variant) over a fallback even if GitHub lists the fallback first.
          const versionKey = comparison === 0 ? latest.version : parsed.version;
          const previous = releases.get(versionKey);

          if (comparison === 0) {
            const rank = targetTags.indexOf(tag);

            if (rank < 0 || (previous && targetTags.indexOf(previous.version) <= rank)) continue;
          } else if (
            previous ||
            (stableTarget && (item.prerelease === true || PRERELEASE_SUFFIX.test(parsed.suffix)))
          ) {
            continue;
          }

          releases.set(versionKey, this.toRelease(item));
        }

        if (pageReleases.length < RELEASES_PER_PAGE) {
          complete = true;
          break;
        }
      } catch (err) {
        logger.warn(`Changelog: failed to list releases for ${repo} — ${httpErrorSummary(err)}`);
        break;
      }
    }

    return {
      releases: [...releases.values()].sort((a, b) =>
        TagParser.compareSemVer(b.version, a.version),
      ),
      complete,
    };
  }

  async fetchReleaseUrl(
    service: Service,
    tag: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const repo = await this.resolveGithubRepo(service, signal);

    if (!repo) return undefined;

    return (await this.fetchRelease(repo, tag, signal))?.htmlUrl;
  }

  async fetchChangelog(service: Service): Promise<ChangelogResponse> {
    const metadata = service.metadata;
    const currentTag = metadata?.currentVersion ?? metadata?.imageTag;
    const tag = metadata?.hasUpdate ? metadata.latestVersion : currentTag;

    if (!tag) {
      return {
        available: false,
        reason: metadata?.latestDigest
          ? "No release tag found for the updated image"
          : "No image tag available",
      };
    }

    const cacheKey = JSON.stringify([service.id, metadata?.image, currentTag, tag]);
    const cached = cache.get(cacheKey);

    if (cached) return cached;

    const repo = await this.resolveGithubRepo(service);

    if (!repo) {
      logger.warn(
        `Changelog: could not resolve GitHub repo for service "${service.name}" (image: ${service.metadata?.image ?? "unknown"})`,
      );

      return { available: false, reason: "Could not resolve GitHub repository" };
    }

    let releases: ChangelogRelease[] = [];
    let complete = true;

    if (metadata?.hasUpdate && currentTag) {
      ({ releases, complete } = await this.fetchReleasesBetween(repo, currentTag, tag));
    }

    // Preserve exact-tag lookup (including its tag variants) as a fallback for repositories
    // that do not expose a semver-compatible release list.
    if (releases.length === 0) {
      const release = await this.fetchRelease(repo, tag);

      if (release) releases = [release];
    }

    if (releases.length === 0) {
      return {
        available: false,
        reason: `No release found for tag "${tag}" in ${repo}`,
      };
    }

    const targetTags = this.releaseTagCandidates(tag);
    const release = releases.find((entry) => targetTags.has(entry.version));
    const result: ChangelogResponse = { available: true, ...(release && { release }), releases };

    if (complete) cache.set(cacheKey, result);

    return result;
  }
}

export const changelogService = new ChangelogService();
