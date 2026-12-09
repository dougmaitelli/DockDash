import { createHash } from "crypto";
import Docker from "dockerode";
import { PassThrough } from "stream";
import { v4 as uuidv4 } from "uuid";

import { ContainerAction, ContainerStats, Service, ServiceSource, ServiceStatus } from "@shared";
import type { FileContentResponse, FileEntry } from "@shared/responseSchemas.js";

import { config } from "../../lib/config.js";
import { detectProtocolByPort, DOCKER_LATEST_TAG } from "../../lib/constants.js";
import type { FileReadOptions } from "../../lib/fileRead.js";
import { fileService } from "../fileService.js";
import { terminalService } from "../terminalService.js";
import type { ContainerRuntime, RuntimeStreamOptions, RuntimeTerminalSession } from "./types.js";

// Docker multiplexed stream header: 1 byte type + 3 bytes padding + 4 bytes payload length
export const DOCKER_STREAM_HEADER_SIZE = 8;

const DOCKER_TIMEOUT_MS = 5_000;
const IMAGE_ID = /^(?:sha256:)?[a-f0-9]{64}$/i;

export type ContainerStateMap = Map<
  string,
  {
    containerId: string;
    state: string;
    image?: string;
    imageTag?: string;
    // null means inspection failed; undefined is a confirmed absence of a repository digest.
    imageDigest: string | undefined | null;
  }
>;

type DockerHostClient = { id: string; name: string; host: string; docker: Docker };

export const DOCKER_CONTAINER_STATE = {
  RUNNING: "running",
  EXITED: "exited",
  DEAD: "dead",
  STOPPED: "stopped",
} as const;

export const DOCKER_CONTAINER_DOWN_STATES: string[] = [
  DOCKER_CONTAINER_STATE.EXITED,
  DOCKER_CONTAINER_STATE.DEAD,
  DOCKER_CONTAINER_STATE.STOPPED,
];

export class DockerRuntime implements ContainerRuntime {
  private readonly logStreams = new Set<PassThrough>();
  private readonly clientsByHost: Map<string, DockerHostClient>;
  private readonly clientsById: Map<string, DockerHostClient>;

  constructor() {
    const clients = config.dockerHostConfigs.map(({ name, host }) => ({
      id: DockerRuntime.hostId(host),
      name,
      host,
      docker: this.buildClient(host),
    }));

    this.clientsByHost = new Map(clients.map((client) => [client.host, client]));
    this.clientsById = new Map(clients.map((client) => [client.id, client]));
  }

  static hostId(host: string): string {
    return createHash("sha256").update(host).digest("hex").slice(0, 16);
  }

  sourceName(service: Service): string | undefined {
    const dockerHostId = service.metadata?.dockerHostId;

    if (!dockerHostId) return undefined;

    return this.clientsById.get(dockerHostId)?.name;
  }

  resolveHost(dockerHostId: string): string | undefined {
    return this.clientsById.get(dockerHostId)?.host;
  }

  getContainer(service: Service): Docker.Container {
    if (service.source !== ServiceSource.DOCKER) throw new Error("Not a Docker service");

    const dockerHostId = service.metadata?.dockerHostId as string | undefined;
    const resolvedHost = dockerHostId ? this.resolveHost(dockerHostId) : undefined;
    const containerId = service.metadata?.containerId as string | undefined;

    if (!resolvedHost || !containerId) throw new Error("Container metadata not available");

    return this.createDockerClientForHost(resolvedHost).getContainer(containerId);
  }

  private buildClient(host: string): Docker {
    if (host.startsWith("unix://")) {
      return new Docker({ socketPath: host.replace("unix://", ""), timeout: DOCKER_TIMEOUT_MS });
    }

    const url = new URL(host.startsWith("tcp://") ? host : `tcp://${host}`);

    return new Docker({
      host: url.hostname,
      port: parseInt(url.port, 10) || 2375,
      timeout: DOCKER_TIMEOUT_MS,
    });
  }

  createDockerClientForHost(host: string): Docker {
    const client = this.clientsByHost.get(host)?.docker;

    if (!client) throw new Error(`Docker host not configured: ${host}`);

    return client;
  }

  createDockerClients(): DockerHostClient[] {
    return [...this.clientsByHost.values()].map((client) => ({ ...client }));
  }

  async *scanDockerContainers(docker: Docker, dockerHost: string): AsyncGenerator<Service> {
    const containers = await docker.listContainers({ all: true });
    const now = new Date().toISOString();

    for (const container of containers) {
      if (!container.Id || !container.Names) continue;

      const name = this.normalizeContainerName(container.Names[0]);

      const containerObj = docker.getContainer(container.Id);
      const inspect = await containerObj.inspect();

      const containerPorts = container.Ports || [];
      // Docker emits one entry per IP family (IPv4 + IPv6) for each binding,
      // so deduplicate by PrivatePort — one PublicPort per unique container port.
      const seenPrivate = new Set<number>();
      const hostPorts = containerPorts
        .filter(
          (p) => p.PublicPort && !seenPrivate.has(p.PrivatePort) && seenPrivate.add(p.PrivatePort),
        )
        .map((p) => p.PublicPort!)
        .sort((a, b) => a - b);

      const boundPort = containerPorts.find((p) => p.PublicPort);
      const host = boundPort?.IP || "localhost";

      const networks = inspect.NetworkSettings?.Networks || {};
      const networkNames = Object.keys(networks);
      const { image, tag: imageTag } = this.parseImage(inspect.Config?.Image || container.Image);
      const imageDigest = (await this.fetchImageDigest(docker, inspect.Image)) ?? undefined;

      yield {
        id: `docker-${uuidv4()}`,
        name,
        host,
        protocol: detectProtocolByPort(hostPorts[0] ?? 0),
        ports: hostPorts,
        checkPort: hostPorts[0],
        source: ServiceSource.DOCKER,
        status:
          container.State === DOCKER_CONTAINER_STATE.RUNNING
            ? ServiceStatus.UP
            : container.State === DOCKER_CONTAINER_STATE.EXITED
              ? ServiceStatus.DOWN
              : ServiceStatus.UNKNOWN,
        metadata: {
          dockerHostId: DockerRuntime.hostId(dockerHost),
          containerId: container.Id,
          containerName: name,
          image,
          imageTag,
          imageDigest,
          networkNames: networkNames,
        },
        createdAt: now,
        updatedAt: now,
      };
    }
  }

  async getContainersStateMap(docker: Docker): Promise<ContainerStateMap> {
    const containers = await docker.listContainers({ all: true });

    const digestByImageId = new Map<string, string | undefined | null>();

    for (const c of containers) {
      if (!digestByImageId.has(c.ImageID)) {
        digestByImageId.set(c.ImageID, await this.fetchImageDigest(docker, c.ImageID));
      }
    }

    const map: ContainerStateMap = new Map();

    for (const c of containers) {
      let ref = c.Image;

      // Docker may list the immutable image ID instead of the configured name:tag.
      if (IMAGE_ID.test(ref)) {
        try {
          ref = (await docker.getContainer(c.Id).inspect()).Config?.Image || ref;
        } catch {
          // Keep the listed state even if this container disappeared during inspection.
        }
      }

      const { image, tag: imageTag } = this.parseImage(ref);
      const entry = {
        containerId: c.Id,
        state: c.State,
        image,
        imageTag,
        imageDigest: digestByImageId.get(c.ImageID),
      };

      for (const name of c.Names ?? []) {
        map.set(this.normalizeContainerName(name), entry);
      }
    }

    return map;
  }

  private async fetchImageDigest(
    docker: Docker,
    imageId: string,
  ): Promise<string | undefined | null> {
    try {
      const imageInfo = await docker.getImage(imageId).inspect();
      const repoDigests: string[] = imageInfo.RepoDigests ?? [];

      return repoDigests[0]?.split("@")[1] ?? undefined;
    } catch {
      return null;
    }
  }

  private normalizeContainerName(name: string): string {
    return name.replace(/^\//, "");
  }

  private parseImage(image: string): { image: string; tag?: string } {
    if (IMAGE_ID.test(image)) return { image };

    // Strip digest (sha256:...) if present
    const withoutDigest = image.split("@")[0];
    // Reconstruct the path segments, splitting the tag off the last segment only
    const segments = withoutDigest.split("/");
    const lastSegment = segments[segments.length - 1];
    const colonIdx = lastSegment.lastIndexOf(":");

    if (colonIdx >= 0) {
      segments[segments.length - 1] = lastSegment.slice(0, colonIdx);

      return { image: segments.join("/"), tag: lastSegment.slice(colonIdx + 1) };
    }

    return { image: withoutDigest, tag: DOCKER_LATEST_TAG };
  }

  async getContainerStats(container: Docker.Container): Promise<ContainerStats> {
    // stream: false fetches a single snapshot instead of a continuous stream.
    // Race against a timeout so a restarting/paused container can't block the caller indefinitely.
    const STATS_TIMEOUT_MS = 3_000;
    const raw = await Promise.race([
      container.stats({ stream: false }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("stats timeout")), STATS_TIMEOUT_MS),
      ),
    ]);

    const cpu = raw.cpu_stats;
    const precpu = raw.precpu_stats;
    const cpuDelta = cpu.cpu_usage.total_usage - precpu.cpu_usage.total_usage;
    const systemDelta = (cpu.system_cpu_usage ?? 0) - (precpu.system_cpu_usage ?? 0);
    const cpuPercent = systemDelta > 0 ? Math.min((cpuDelta / systemDelta) * 100, 100) : 0;

    const mem = raw.memory_stats;
    // cgroup v2 uses inactive_file; v1 exposes cache — both should be subtracted
    const memCache = mem.stats?.inactive_file ?? mem.stats?.cache ?? 0;
    const memoryUsed = (mem.usage ?? 0) - memCache;
    const memoryLimit = mem.limit ?? 0;
    const memoryPercent = memoryLimit > 0 ? Math.round((memoryUsed / memoryLimit) * 1000) / 10 : 0;

    const nets = Object.values(raw.networks ?? {}) as { rx_bytes: number; tx_bytes: number }[];
    const networkRx = nets.reduce((s, n) => s + (n.rx_bytes ?? 0), 0);
    const networkTx = nets.reduce((s, n) => s + (n.tx_bytes ?? 0), 0);

    const blkio = (raw.blkio_stats?.io_service_bytes_recursive ?? []) as {
      op: string;
      value: number;
    }[];
    const blockRead = blkio
      .filter((e) => e.op.toLowerCase() === "read")
      .reduce((s, e) => s + e.value, 0);
    const blockWrite = blkio
      .filter((e) => e.op.toLowerCase() === "write")
      .reduce((s, e) => s + e.value, 0);

    return {
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memoryUsed,
      memoryLimit,
      memoryPercent,
      networkRx,
      networkTx,
      blockRead,
      blockWrite,
    };
  }

  async openLogStream(
    container: Docker.Container,
    options: RuntimeStreamOptions,
  ): Promise<NodeJS.ReadableStream & { destroy: () => void }> {
    const inspect = await container.inspect();
    const isTty = inspect.Config?.Tty ?? false;
    const output = new PassThrough();

    this.logStreams.add(output);
    output.once("close", () => this.logStreams.delete(output));

    container.logs(
      { follow: true, stdout: true, stderr: true, tail: 100, timestamps: true },
      (err, stream) => {
        if (err || !stream) {
          output.destroy(err ?? new Error("Stream unavailable"));

          return;
        }

        if (output.destroyed) {
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();

          return;
        }

        output.once("close", () =>
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.(),
        );

        output.on("drain", () => stream.resume());
        const emitLines = (chunk: Buffer) => {
          for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
            if (output.destroyed) return;

            if (
              output.readableLength + output.writableLength + Buffer.byteLength(line) >
              options.maxBufferBytes
            ) {
              output.destroy(new Error("Log output buffer limit exceeded"));

              return;
            }

            if (!output.write(line)) stream.pause();
          }
        };

        if (isTty) {
          stream.on("data", emitLines);
        } else {
          let buf = Buffer.alloc(0);

          stream.on("data", (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);

            while (buf.length >= DOCKER_STREAM_HEADER_SIZE) {
              const size = buf.readUInt32BE(4);

              if (size > options.maxBufferBytes) {
                output.destroy(new Error("Log frame size limit exceeded"));

                return;
              }

              if (buf.length < DOCKER_STREAM_HEADER_SIZE + size) break;

              const type = buf[0];
              const payload = buf.subarray(
                DOCKER_STREAM_HEADER_SIZE,
                DOCKER_STREAM_HEADER_SIZE + size,
              );

              if (type === 1 || type === 2) emitLines(payload);

              buf = buf.subarray(DOCKER_STREAM_HEADER_SIZE + size);
            }
          });
        }

        stream.on("end", () => output.end());
        stream.on("error", (e) => output.destroy(e));
      },
    );

    return output;
  }

  async action(service: Service, action: ContainerAction): Promise<void> {
    const container = this.getContainer(service);

    if (action === ContainerAction.STOP) await container.stop();
    else if (action === ContainerAction.START) await container.start();
    else await container.restart();
  }

  stats(service: Service): Promise<ContainerStats> {
    return this.getContainerStats(this.getContainer(service));
  }

  logs(
    service: Service,
    options: RuntimeStreamOptions,
  ): Promise<NodeJS.ReadableStream & { destroy: () => void }> {
    return this.openLogStream(this.getContainer(service), options);
  }

  openTerminal(
    userSessionId: string,
    service: Service,
    cols: number,
    rows: number,
    _options: RuntimeStreamOptions,
  ): Promise<RuntimeTerminalSession> {
    return terminalService.openSession(userSessionId, this.getContainer(service), cols, rows);
  }

  listFiles(service: Service, path: string): Promise<FileEntry[]> {
    return fileService.listFiles(this.getContainer(service), path);
  }

  readFile(service: Service, path: string, options: FileReadOptions): Promise<FileContentResponse> {
    return fileService.readFile(this.getContainer(service), path, options);
  }

  writeFile(service: Service, path: string, content: string): Promise<void> {
    return fileService.writeFile(this.getContainer(service), path, content);
  }

  closeLogStreams(): void {
    for (const stream of this.logStreams) stream.destroy();

    this.logStreams.clear();
  }
}

export let dockerRuntime: DockerRuntime = new DockerRuntime();

export function overrideDockerRuntime(instance: DockerRuntime): void {
  dockerRuntime = instance;
}
