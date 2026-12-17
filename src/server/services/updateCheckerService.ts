import { formatImageDigest } from "@shared";

import { serviceRepository } from "../db/serviceRepository.js";
import { t } from "../i18n/index.js";
import { DOCKER_LATEST_TAG } from "../lib/constants.js";
import { logger } from "../lib/logService.js";
import { TagParser } from "../lib/tagParser.js";
import { changelogService } from "./changelogService.js";
import { ConcurrentService } from "./ConcurrentService.js";
import { containerRuntimeService } from "./containerRuntime/containerRuntimeService.js";
import { notificationService } from "./notificationService.js";
import { type ImageRef, registryClient } from "./registryClient.js";

const VERSION_RETRY_MS = 15 * 60_000;
const ENRICHMENT_BUDGET_MS = 30_000;
const PUBLISH_RESERVE_MS = 5_000;

type Service = ReturnType<typeof serviceRepository.getServices>[number];
type UpdateNotice = {
  name: string;
  currentVersion: string;
  latestVersion: string;
  releaseUrl?: string;
};

type CollectedCheck = {
  service: Service;
  ref: ImageRef;
  versionRetryAt?: number;
  hasUpdate: boolean;
  currentVersion?: string;
  latestVersion?: string;
  latestDigest?: string;
  releaseUrl?: string;
};

export class UpdateCheckerService extends ConcurrentService {
  protected readonly concurrencyLimit = 5;

  async checkAllServicesForUpdates(signal?: AbortSignal, expiresAt = Infinity): Promise<void> {
    const services = serviceRepository.getServices();
    const containerServices = services.filter((service) =>
      containerRuntimeService.isContainer(service),
    );

    const results = await this.mapWithConcurrency(containerServices, (service) =>
      signal?.aborted ? Promise.resolve(null) : this.checkServiceForUpdate(service, signal),
    );

    if (signal?.aborted) return;

    await this.enrichUpdates(results, expiresAt, signal);

    if (signal?.aborted) return;

    // All registry and release-link requests have settled. Compare and publish
    // synchronously, so no worker writes status while another is still scanning.
    const newUpdates: UpdateNotice[] = [];

    for (const check of results) {
      if (!check) continue;

      const { service, hasUpdate, currentVersion, latestVersion, latestDigest, releaseUrl } = check;
      const current = serviceRepository.getService(service.id!);

      if (
        !current?.metadata ||
        !service.metadata ||
        current.metadata.image !== service.metadata.image ||
        current.metadata.imageTag !== service.metadata.imageTag ||
        current.metadata.imageDigest !== service.metadata.imageDigest
      )
        continue;

      const previousHasUpdate = current.metadata.hasUpdate;

      serviceRepository.updateServiceMetadata(service.id!, {
        hasUpdate,
        currentVersion,
        latestVersion,
        latestDigest,
        versionRetryAt: check.versionRetryAt,
        updateCheckedAt: new Date().toISOString(),
      });

      if (hasUpdate && !previousHasUpdate) {
        newUpdates.push({
          name: current.name,
          currentVersion: latestDigest
            ? formatImageDigest(current.metadata.imageDigest!)
            : current.metadata.imageTag!,
          latestVersion: latestDigest ? formatImageDigest(latestDigest) : latestVersion!,
          releaseUrl,
        });
      }
    }

    if (newUpdates.length === 0) return;

    const titleKey =
      newUpdates.length === 1 ? "notifications.updateAvailable" : "notifications.updatesAvailable";
    const title = t(titleKey);

    const body = newUpdates
      .map(
        ({ name, currentVersion, latestVersion, releaseUrl }) =>
          `• ${t("notifications.updateEntry", { name, currentVersion, latestVersion })}${releaseUrl ? `\n  ${releaseUrl}` : ""}`,
      )
      .join("\n");

    notificationService.notify(title, body, "warning").catch(() => {});
  }

  private async enrichUpdates(
    results: (CollectedCheck | null)[],
    expiresAt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const now = Date.now();
    const pending = results.filter((check): check is CollectedCheck => {
      if (!check?.hasUpdate) return false;

      if (check.latestDigest && (!check.latestVersion || !check.currentVersion)) {
        return (check.versionRetryAt ?? 0) <= now;
      }

      return !check.service.metadata?.hasUpdate && notificationService.configured;
    });

    if (!pending.length) return;

    // A slow registry must not occupy the detection workers or cancel the whole scan.
    // Give previously skipped services priority over repeated misses.
    pending.sort((a, b) => (a.versionRetryAt ?? 0) - (b.versionRetryAt ?? 0));
    const budget = Math.min(
      ENRICHMENT_BUDGET_MS,
      expiresAt - performance.now() - PUBLISH_RESERVE_MS,
    );

    if (budget <= 0) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    const lookup = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

    try {
      await this.mapWithConcurrency(pending, (check) => this.enrichUpdate(check, lookup));
    } finally {
      clearTimeout(timer);
    }
  }

  private async enrichUpdate(check: CollectedCheck, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;

    const { service, latestDigest } = check;

    if (latestDigest && (!check.latestVersion || !check.currentVersion)) {
      const running = service.metadata!.imageDigest!;
      const missing: string[] = [];

      if (!check.latestVersion) missing.push(latestDigest);

      if (!check.currentVersion) missing.push(running);

      const versions = await registryClient.resolveDigestVersions(check.ref, missing, signal);

      check.latestVersion ??= versions.get(latestDigest);
      check.currentVersion ??= versions.get(running);
      check.versionRetryAt =
        check.latestVersion && check.currentVersion ? undefined : Date.now() + VERSION_RETRY_MS;
    }

    if (
      signal.aborted ||
      !check.latestVersion ||
      service.metadata?.hasUpdate ||
      !notificationService.configured
    )
      return;

    try {
      check.releaseUrl = await changelogService.fetchReleaseUrl(
        service,
        check.latestVersion,
        signal,
      );
    } catch {
      logger.warn(`Update notification: release lookup failed for "${service.name}"`);
    }
  }

  private async checkServiceForUpdate(
    service: Service,
    signal?: AbortSignal,
  ): Promise<CollectedCheck | null> {
    const metadata = service.metadata;

    if (!metadata?.image || !metadata.imageTag) return null;

    const { image, imageTag } = metadata;

    logger.debug(`Update check: checking "${service.name}" (${image}:${imageTag})`);

    const ref = registryClient.parseImageRef(`${image}:${imageTag}`);

    let versionRetryAt: number | undefined;
    let latestVersion: string | undefined;
    let latestDigest: string | undefined;

    try {
      const parsed = imageTag === DOCKER_LATEST_TAG ? null : TagParser.extractSemVer(imageTag);

      if (parsed) {
        const allTags = await registryClient.getRepositoryTags(ref, parsed.prefix, signal);

        if (!allTags?.length) return null; // Can't determine — preserve existing status

        let highest = parsed;
        let highestTag: string | undefined;

        for (const tag of allTags) {
          const candidate = TagParser.extractSemVer(tag);

          if (!candidate) continue;

          if (!TagParser.sameFamily(candidate, parsed)) continue;

          const cmp = TagParser.compareSemVer(candidate, highest);

          if (cmp > 0 || (cmp === 0 && candidate.parts.length > highest.parts.length)) {
            highest = candidate;
            highestTag = tag;
          }
        }

        // A more specific spelling of the same version is not an update.
        if (highestTag && TagParser.compareSemVer(highest, parsed) > 0) latestVersion = highestTag;
      } else {
        const localDigest = metadata.imageDigest;

        if (!localDigest) return null;

        const registryDigest = await registryClient.getManifestDigest(ref, signal);

        if (!registryDigest) return null;

        if (registryDigest !== localDigest) {
          latestDigest = registryDigest;

          if (metadata.latestDigest === registryDigest) {
            latestVersion = metadata.latestVersion;
            versionRetryAt = metadata.versionRetryAt;
          }
        }
      }
    } catch (err) {
      logger.error(
        `Update check failed for service "${service.name}": ${err instanceof Error ? err.message : String(err)}`,
      );

      return null;
    }

    return {
      service,
      ref,
      hasUpdate: Boolean(latestDigest || latestVersion),
      currentVersion: metadata.currentVersion,
      latestVersion,
      latestDigest,
      versionRetryAt,
    };
  }
}

export const updateCheckerService = new UpdateCheckerService();
