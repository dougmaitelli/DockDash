import axios from "axios";
import net from "net";

import type { ServiceMetadata } from "@shared";
import { Service, ServiceProtocol, ServiceSource, ServiceStatus } from "@shared";

import { historyRepository } from "../db/historyRepository.js";
import { serviceRepository } from "../db/serviceRepository.js";
import { t } from "../i18n/index.js";
import { config } from "../lib/config.js";
import { detectProtocolByPort, USER_AGENT } from "../lib/constants.js";
import { logger } from "../lib/logService.js";
import { TagParser } from "../lib/tagParser.js";
import { ConcurrentService } from "./ConcurrentService.js";
import {
  type ContainerStateMap,
  DOCKER_CONTAINER_DOWN_STATES,
  DOCKER_CONTAINER_STATE,
  dockerRuntime,
} from "./containerRuntime/dockerRuntime.js";
import { kubernetesRuntime } from "./containerRuntime/kubernetesRuntime.js";
import { notificationService } from "./notificationService.js";

const HTTP_TIMEOUT = 1000;
const TCP_TIMEOUT = 1000;

interface StatusChange {
  name: string;
  previousStatus: ServiceStatus;
  status: ServiceStatus | null;
}

export class HealthCheckService extends ConcurrentService {
  protected readonly concurrencyLimit = 20;
  private readonly dockerHostConcurrencyLimit = 5;

  private async checkSingleDockerService(
    service: Service,
    stateMap?: ContainerStateMap | null,
  ): Promise<ServiceStatus | null> {
    const dockerHostId = service.metadata?.dockerHostId;
    const resolvedHost = dockerHostId ? dockerRuntime.resolveHost(dockerHostId) : undefined;
    const containerName = service.metadata?.containerName;

    try {
      let status: ServiceStatus;

      if (!resolvedHost || !containerName || stateMap === null) {
        status = ServiceStatus.UNKNOWN;
      } else {
        const map =
          stateMap ??
          (await dockerRuntime.getContainersStateMap(
            dockerRuntime.createDockerClientForHost(resolvedHost),
          ));
        const containerInfo = map.get(containerName);

        if (!containerInfo) {
          status = ServiceStatus.DOWN;
        } else if (containerInfo.state === DOCKER_CONTAINER_STATE.RUNNING) {
          status = ServiceStatus.UP;
        } else if (DOCKER_CONTAINER_DOWN_STATES.includes(containerInfo.state)) {
          status = ServiceStatus.DOWN;
        } else {
          status = ServiceStatus.UNKNOWN;
        }

        if (containerInfo) {
          const prevTag = service.metadata?.imageTag;
          const newTag = containerInfo.imageTag;
          const hasUpdate = service.metadata?.hasUpdate;
          const latestVersion = service.metadata?.latestVersion;

          const patch: Partial<ServiceMetadata> = {
            containerId: containerInfo.containerId,
            ...(containerInfo.image && { image: containerInfo.image }),
            imageTag: newTag,
            imageDigest: containerInfo.imageDigest,
          };

          if (
            hasUpdate &&
            newTag &&
            newTag !== prevTag &&
            this.isUpdateApplied(newTag, latestVersion)
          ) {
            patch.hasUpdate = false;
            patch.latestVersion = "";
          }

          serviceRepository.updateServiceMetadata(service.id!, patch);
        }
      }

      return status;
    } catch (err) {
      logger.error(
        `Health check failed for Docker service "${service.name}": ${err instanceof Error ? err.message : String(err)}`,
      );

      // Can't reach the Docker host — state is unknown, not necessarily down.
      return ServiceStatus.UNKNOWN;
    }
  }

  private async checkSingleNetworkService(service: Service): Promise<ServiceStatus | null> {
    try {
      return await this.checkNetworkService(service);
    } catch (err) {
      logger.error(
        `Health check failed for network service "${service.name}": ${err instanceof Error ? err.message : String(err)}`,
      );

      return null;
    }
  }

  async checkSingleService(serviceId: string): Promise<ServiceStatus | null> {
    const service = serviceRepository.getService(serviceId);

    if (!service) return null;

    const status =
      service.source === ServiceSource.DOCKER
        ? await this.checkSingleDockerService(service)
        : service.source === ServiceSource.KUBERNETES
          ? await kubernetesRuntime.status(service).catch(() => ServiceStatus.UNKNOWN)
          : await this.checkSingleNetworkService(service);

    if (status !== null) {
      this.commitStatus(service, status);
      await this.notifyStatusChanges([
        { name: service.name, previousStatus: service.status, status },
      ]);
    }

    return status;
  }

  async checkAllServices(): Promise<{ updated: number; errors: number }> {
    const services = serviceRepository.getServices();
    let updated = 0;
    let errors = 0;

    // Pre-fetch one stateMap per Docker host so checkSingleDockerService
    // doesn't call listContainers once per container.
    const hostById = services
      .filter((s) => s.source === ServiceSource.DOCKER)
      .reduce((map, service) => {
        const dockerHostId = service.metadata?.dockerHostId;
        const resolvedHost = dockerHostId ? dockerRuntime.resolveHost(dockerHostId) : undefined;

        if (resolvedHost && dockerHostId) map.set(dockerHostId, resolvedHost);

        return map;
      }, new Map<string, string>());

    const hostStates = await this.mapWithConcurrency(
      [...hostById],
      async ([dockerHostId, resolvedHost]): Promise<[string, ContainerStateMap | null]> => {
        try {
          const stateMap = await dockerRuntime.getContainersStateMap(
            dockerRuntime.createDockerClientForHost(resolvedHost),
          );

          return [dockerHostId, stateMap];
        } catch (err) {
          logger.error(
            `Failed to fetch container states for Docker host ${resolvedHost}: ${err instanceof Error ? err.message : String(err)}`,
          );

          return [dockerHostId, null];
        }
      },
      this.dockerHostConcurrencyLimit,
    );
    const stateMapByHostId = new Map(hostStates);

    const statuses = await this.mapWithConcurrency(services, async (service) => {
      let status: ServiceStatus | null;

      if (service.source === ServiceSource.DOCKER) {
        const dockerHostId = service.metadata?.dockerHostId;

        status = await this.checkSingleDockerService(
          service,
          dockerHostId ? stateMapByHostId.get(dockerHostId) : undefined,
        );
      } else if (service.source === ServiceSource.KUBERNETES) {
        status = await kubernetesRuntime.status(service).catch(() => ServiceStatus.UNKNOWN);
      } else {
        status = await this.checkSingleNetworkService(service);
      }

      if (status !== null) this.commitStatus(service, status);

      return { name: service.name, previousStatus: service.status, status };
    });

    for (const { previousStatus, status } of statuses) {
      if (status === null) errors++;
      else if (status !== previousStatus) updated++;
    }

    await this.notifyStatusChanges(statuses);

    return { updated, errors };
  }

  private isUpdateApplied(newTag: string, latestVersion: string | undefined): boolean {
    const newParsed = TagParser.extractSemVer(newTag);
    const latestParsed = latestVersion ? TagParser.extractSemVer(latestVersion) : null;

    return !newParsed || !latestParsed || TagParser.compareSemVer(newParsed, latestParsed) >= 0;
  }

  private async checkTcp(host: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      const timer = setTimeout(() => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(false);
      }, TCP_TIMEOUT);

      socket.once("connect", () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      socket.connect(port, host);
    });
  }

  private async checkHttp(
    host: string,
    port: number,
    protocol: ServiceProtocol.HTTP | ServiceProtocol.HTTPS,
  ): Promise<boolean> {
    try {
      const url = `${protocol}://${host}:${port}`;
      const resp = await axios.get(url, {
        timeout: HTTP_TIMEOUT,
        validateStatus: () => true,
        headers: { "User-Agent": USER_AGENT },
      });

      return resp.status < 500;
    } catch {
      return false;
    }
  }

  private async checkNetworkService(service: Service): Promise<ServiceStatus> {
    const port = service.checkPort;

    if (!port) return ServiceStatus.UNKNOWN;

    const protocol = service.protocol ?? detectProtocolByPort(port);

    if (protocol === ServiceProtocol.HTTP || protocol === ServiceProtocol.HTTPS) {
      const httpOk = await this.checkHttp(service.host, port, protocol);

      if (httpOk) return ServiceStatus.UP;

      // HTTP probe failed, fall back to raw TCP
      return (await this.checkTcp(service.host, port)) ? ServiceStatus.UP : ServiceStatus.DOWN;
    }

    return (await this.checkTcp(service.host, port)) ? ServiceStatus.UP : ServiceStatus.DOWN;
  }

  private commitStatus(service: Service, status: ServiceStatus): void {
    this.logStatusChange(service.name, service.status, status);
    serviceRepository.updateServiceStatus(service.id!, status);

    if (config.healthHistoryEnabled) {
      historyRepository.addHealthHistory(service.id!, status);
    }
  }

  private logStatusChange(name: string, oldStatus: ServiceStatus, newStatus: ServiceStatus): void {
    if (oldStatus !== newStatus) {
      logger.info(`Service "${name}" status changed: ${oldStatus} -> ${newStatus}`);
    }
  }

  private async notifyStatusChanges(statuses: StatusChange[]): Promise<void> {
    if (!notificationService.configured) return;

    const down = statuses.filter(
      ({ previousStatus, status }) => status === ServiceStatus.DOWN && previousStatus !== status,
    );
    const recovered = statuses.filter(
      ({ previousStatus, status }) =>
        status === ServiceStatus.UP && previousStatus === ServiceStatus.DOWN,
    );

    if (down.length + recovered.length === 0) return;

    let title: string;
    let body: string;

    if (down.length + recovered.length === 1) {
      const { name } = down[0] ?? recovered[0];

      title = down.length
        ? t("notifications.serviceDown", { name })
        : t("notifications.serviceRecovered", { name });
      body = down.length
        ? t("notifications.serviceDownBody", { name })
        : t("notifications.serviceRecoveredBody", { name });
    } else {
      title = t("notifications.serviceStatusChanges");
      const sections: string[] = [];

      if (down.length) {
        sections.push(
          [
            t("notifications.servicesDown", { total: String(down.length) }),
            ...down.map(({ name }) => `- ${name}`),
          ].join("\n"),
        );
      }

      if (recovered.length) {
        sections.push(
          [
            t("notifications.servicesRecovered", { total: String(recovered.length) }),
            ...recovered.map(({ name }) => `- ${name}`),
          ].join("\n"),
        );
      }

      body = sections.join("\n\n");
    }

    try {
      await notificationService.notify(title, body, down.length ? "failure" : "success");
    } catch {
      // notify() logs delivery failures; health checks and persistence still succeed.
    }
  }
}

export const healthCheckService = new HealthCheckService();
