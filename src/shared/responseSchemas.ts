import { z } from "zod";

import type { ClientSchemaConfig } from "./configSchema.js";
import type { Service } from "./Service.js";
import type { ServiceWithPosition } from "./ServiceWithPosition.js";
import type {
  DashboardData,
  DockerHostDescriptor,
  ServiceLink,
  ServicePosition,
  ServiceStatusItem,
} from "./types.js";
import { ServiceLinkType, ServiceProtocol, ServiceSource, ServiceStatus } from "./types.js";

export const serviceMetadataResponseSchema = z
  .object({
    dockerHostId: z.string().optional(),
    containerId: z.string().optional(),
    containerName: z.string().optional(),
    clusterId: z.string().optional(),
    kubernetesContext: z.string().optional(),
    namespace: z.string().optional(),
    podUid: z.string().optional(),
    podName: z.string().optional(),
    workloadKind: z.string().optional(),
    workloadName: z.string().optional(),
    networkNames: z.array(z.string()).optional(),
    image: z.string().optional(),
    imageTag: z.string().optional(),
    imageDigest: z.string().optional(),
    currentVersion: z.string().optional(),
    hasUpdate: z.boolean().optional(),
    latestVersion: z.string().optional(),
    latestDigest: z.string().optional(),
    versionRetryAt: z.number().optional(),
    updateCheckedAt: z.string().optional(),
  })
  .strip();

export const serviceResponseSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    host: z.string(),
    protocol: z.enum(ServiceProtocol).nullable().optional(),
    ports: z.array(z.number().int()),
    checkPort: z.number().int().nullable().optional(),
    source: z.enum(ServiceSource),
    status: z.enum(ServiceStatus),
    metadata: serviceMetadataResponseSchema.optional(),
    labels: z.array(z.string()).default([]),
    sourceName: z.string().optional(),
    onDashboard: z.boolean().optional(),
    cpuPercent: z.number().optional(),
    memoryPercent: z.number().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strip() satisfies z.ZodType<Service>;

export const composePinSchema = z.object({
  file: z.string(),
  target: z.string(),
  applied: z.boolean(),
  revision: z.string(),
});
export type ComposePin = z.infer<typeof composePinSchema>;

export const servicePositionResponseSchema = z
  .object({
    serviceId: z.string(),
    x: z.number(),
    y: z.number(),
    parentId: z.string().optional(),
    w: z.number().optional(),
    h: z.number().optional(),
  })
  .strip() satisfies z.ZodType<ServicePosition>;

export const serviceWithPositionResponseSchema = serviceResponseSchema.extend({
  position: servicePositionResponseSchema.nullable(),
}) satisfies z.ZodType<ServiceWithPosition>;

export const serviceLinkResponseSchema = z
  .object({
    id: z.string(),
    sourceId: z.string(),
    sourceName: z.string().optional(),
    targetId: z.string(),
    targetName: z.string().optional(),
    type: z.enum(ServiceLinkType),
    label: z.string().optional(),
    description: z.string().optional(),
    targetPort: z.number().int().optional(),
    protocol: z.enum(ServiceProtocol).nullable().optional(),
    createdAt: z.string().optional(),
  })
  .strip() satisfies z.ZodType<ServiceLink>;

export const dashboardDataResponseSchema = z
  .object({
    services: z.array(serviceWithPositionResponseSchema),
    links: z.array(serviceLinkResponseSchema),
  })
  .strip() satisfies z.ZodType<DashboardData>;

export const serviceStatusResponseSchema = z
  .object({
    id: z.string(),
    status: z.enum(ServiceStatus),
    metadata: serviceMetadataResponseSchema.partial().optional(),
    cpuPercent: z.number().optional(),
    memoryPercent: z.number().optional(),
  })
  .strip() satisfies z.ZodType<ServiceStatusItem>;

export const healthHistoryResponseSchema = z.array(
  z.union([z.enum(ServiceStatus), z.literal("mixed"), z.null()]),
);

export const resourceHistoryResponseSchema = z.array(
  z.object({ cpuPercent: z.number(), memoryPercent: z.number() }).strip().nullable(),
);

export const dockerHostDescriptorResponseSchema = z
  .object({ id: z.string(), name: z.string(), host: z.string() })
  .strip() satisfies z.ZodType<DockerHostDescriptor>;

export const dockerHostHealthResponseSchema = z.array(
  dockerHostDescriptorResponseSchema.extend({
    connected: z.boolean(),
    containers: z.number().int().optional(),
    containersRunning: z.number().int().optional(),
    containersPaused: z.number().int().optional(),
    containersStopped: z.number().int().optional(),
    serverVersion: z.string().optional(),
    error: z.string().optional(),
  }),
);

export const kubernetesClusterHealthResponseSchema = z.array(
  z
    .object({
      context: z.string(),
      connected: z.boolean(),
      namespaces: z.number().int().optional(),
      pods: z.number().int().optional(),
      error: z.string().optional(),
    })
    .strip(),
);

export const sseScanDoneResponseSchema = z
  .object({ count: z.number().int().nonnegative() })
  .strip();
export const sseScanErrorResponseSchema = z.object({ message: z.string() }).strip();

export const apiSuccessResponseSchema = z.object({ success: z.boolean() }).strip();
export const serviceLabelsResponseSchema = z.array(z.string());

export const savePositionsResponseSchema = z
  .object({ positions: z.array(servicePositionResponseSchema) })
  .strip();

export const checkAllServicesResponseSchema = z
  .object({ status: z.literal("running"), message: z.string() })
  .strip();

export const containerStatsResponseSchema = z
  .object({
    cpuPercent: z.number(),
    memoryUsed: z.number(),
    memoryLimit: z.number(),
    memoryPercent: z.number(),
    networkScope: z.enum(["pod", "container"]).optional(),
    networkRx: z.number().nullable(),
    networkTx: z.number().nullable(),
    blockRead: z.number().nullable(),
    blockWrite: z.number().nullable(),
  })
  .strip();

export const changelogReleaseResponseSchema = z
  .object({
    version: z.string(),
    publishedAt: z.string(),
    body: z.string(),
    htmlUrl: z.string(),
  })
  .strip();

export const changelogResponseSchema = z.discriminatedUnion("available", [
  z
    .object({
      available: z.literal(true),
      // Intermediate release notes may exist without a GitHub release for the target image tag.
      release: changelogReleaseResponseSchema.optional(),
      releases: z.array(changelogReleaseResponseSchema),
    })
    .strip(),
  z.object({ available: z.literal(false), reason: z.string() }).strip(),
]);

export const appUpdateResponseSchema = z
  .object({ hasUpdate: z.boolean(), release: changelogReleaseResponseSchema.optional() })
  .strip();

export const filesResponseSchema = z
  .object({
    path: z.string(),
    entries: z.array(
      z
        .object({
          name: z.string(),
          type: z.enum(["directory", "file", "symlink", "other"]),
          size: z.number(),
          permissions: z.string(),
          modified: z.string(),
        })
        .strip(),
    ),
  })
  .strip();

export const fileContentResponseSchema = z
  .object({ path: z.string(), content: z.string() })
  .strip();

export const dashboardConfigResponseSchema = z
  .object({
    version: z.string(),
    appriseConfigured: z.boolean(),
    certVaultConfigured: z.boolean(),
    certVaultUrl: z.string().nullable(),
    dockerHosts: z.array(z.string()),
    kubernetesEnabled: z.string(),
    kubernetesContexts: z.array(z.string()),
    kubernetesNamespaces: z.array(z.string()),
    networkCidrs: z.array(z.string()),
    healthCheckInterval: z.number(),
    resourceMonitorInterval: z.number(),
    updateCheckInterval: z.number(),
    certificateCheckInterval: z.number(),
    certificateExpiryThresholds: z.string(),
    containerControlsEnabled: z.boolean(),
    healthHistoryEnabled: z.boolean(),
    healthHistoryTtlDays: z.number(),
    resourceMonitorEnabled: z.boolean(),
    cpuSpikeThreshold: z.number(),
    memorySpikeThreshold: z.number(),
    spikeDurationThreshold: z.number(),
    composeRoot: z.string().nullable().default(null),
    fileExplorerEnabled: z.boolean(),
    terminalEnabled: z.boolean(),
  })
  .strip() satisfies z.ZodType<
  { version: string; appriseConfigured: boolean; certVaultConfigured: boolean } & ClientSchemaConfig
>;

export const tlsCertificateResponseSchema = z.object({
  serviceId: z.string(),
  hostname: z.string(),
  port: z.number().int(),
  health: z.enum(["healthy", "warning", "error"]),
  certVaultStatus: z.enum(["in-use", "different"]).optional(),
  trusted: z.boolean(),
  hostnameValid: z.boolean(),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  daysRemaining: z.number().int().nullable(),
  issuer: z.string().nullable(),
  serial: z.string().nullable(),
  fingerprintSha256: z.string().nullable(),
  domains: z.array(z.string()),
  error: z.string().optional(),
});

export const authStateResponseSchema = z
  .object({
    enabled: z.boolean(),
    user: z
      .object({
        sub: z.string(),
        name: z.string().optional(),
        email: z.string().optional(),
        picture: z.string().optional(),
      })
      .strip()
      .nullable(),
  })
  .strip();

export const authLogoutResponseSchema = z.object({ ok: z.literal(true) }).strip();

export const sseTerminalSessionResponseSchema = z.object({ sessionId: z.string() }).strip();

export type ApiSuccess = z.infer<typeof apiSuccessResponseSchema>;
export type AppUpdateInfo = z.infer<typeof appUpdateResponseSchema>;
export type AuthStateResponse = z.infer<typeof authStateResponseSchema>;
export type ChangelogRelease = z.infer<typeof changelogReleaseResponseSchema>;
export type ChangelogResponse = z.infer<typeof changelogResponseSchema>;
export type CheckAllServicesResponse = z.infer<typeof checkAllServicesResponseSchema>;
export type ContainerStats = z.infer<typeof containerStatsResponseSchema>;
export type TlsCertificate = z.infer<typeof tlsCertificateResponseSchema>;
export type CertificateHealth = TlsCertificate["health"];
export type CertVaultStatus = NonNullable<TlsCertificate["certVaultStatus"]>;
export type DashboardConfig = z.infer<typeof dashboardConfigResponseSchema>;
export type DockerHostHealth = z.infer<typeof dockerHostHealthResponseSchema>[number];
export type KubernetesClusterHealth = z.infer<typeof kubernetesClusterHealthResponseSchema>[number];
export type FileContentResponse = z.infer<typeof fileContentResponseSchema>;
export type FilesResponse = z.infer<typeof filesResponseSchema>;
export type FileEntry = FilesResponse["entries"][number];
export type HealthBucket = z.infer<typeof healthHistoryResponseSchema>[number];
export type ResourceBucket = z.infer<typeof resourceHistoryResponseSchema>[number];
export type SavePositionsResponse = z.infer<typeof savePositionsResponseSchema>;
export type SseScanDonePayload = z.infer<typeof sseScanDoneResponseSchema>;
export type SseScanErrorPayload = z.infer<typeof sseScanErrorResponseSchema>;
export type SseTerminalSessionPayload = z.infer<typeof sseTerminalSessionResponseSchema>;
