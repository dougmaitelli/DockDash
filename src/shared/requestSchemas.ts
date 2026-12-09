import { z } from "zod";

import {
  normalizeServiceLabel,
  SERVICE_LABEL_MAX_COUNT,
  SERVICE_LABEL_MAX_LENGTH,
} from "./serviceLabels.js";
import { ServiceLinkType, ServiceProtocol, ServiceSource } from "./types.js";

const nonEmptyString = z.string().trim().min(1);
const port = z.number().int().min(1).max(65535);
const serviceLabel = nonEmptyString.max(SERVICE_LABEL_MAX_LENGTH);
const serviceLabels = z
  .array(serviceLabel)
  .max(SERVICE_LABEL_MAX_COUNT)
  .superRefine((labels, ctx) => {
    const seen = new Set<string>();

    labels.forEach((label, index) => {
      const normalized = normalizeServiceLabel(label);

      if (seen.has(normalized)) {
        ctx.addIssue({
          code: "custom",
          message: "Duplicate service label",
          path: [index],
        });
      }

      seen.add(normalized);
    });
  });

const serviceMetadataSchema = z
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
  })
  .strict();

export const createServiceRequestSchema = z
  .object({
    name: nonEmptyString,
    host: nonEmptyString,
    protocol: z.enum(ServiceProtocol).nullable().optional(),
    ports: z.array(port).optional(),
    checkPort: port.optional(),
    source: z.enum(ServiceSource).optional(),
    metadata: serviceMetadataSchema.optional(),
    labels: serviceLabels.optional(),
  })
  .strict();

export const applyComposeUpdateSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    expectedVersion: z.string().min(1).max(128),
  })
  .strict();
export type ApplyComposeUpdate = z.infer<typeof applyComposeUpdateSchema>;

export const updateServiceRequestSchema = z
  .object({
    name: nonEmptyString.optional(),
    host: nonEmptyString.optional(),
    protocol: z.enum(ServiceProtocol).nullable().optional(),
    ports: z.array(port).nullable().optional(),
    checkPort: port.nullable().optional(),
    labels: serviceLabels.optional(),
  })
  .strict();

export const assignServiceLabelsRequestSchema = z
  .object({
    serviceIds: z
      .array(nonEmptyString)
      .min(1)
      .transform((ids) => [...new Set(ids)]),
    labels: serviceLabels.refine((labels) => labels.length > 0, "At least one label is required"),
  })
  .strict();

export const createLinkRequestSchema = z
  .object({
    sourceId: nonEmptyString,
    targetId: nonEmptyString,
    type: z.enum(ServiceLinkType).optional(),
    label: z.string().optional(),
    description: z.string().optional(),
    targetPort: port.optional(),
    protocol: z.enum(ServiceProtocol).optional(),
  })
  .strict()
  .refine(({ sourceId, targetId }) => sourceId !== targetId, {
    message: "source and target cannot be the same",
    path: ["targetId"],
  });

export const updateLinkRequestSchema = z
  .object({
    type: z.enum(ServiceLinkType).optional(),
    label: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    targetPort: port.nullable().optional(),
    protocol: z.enum(ServiceProtocol).nullable().optional(),
  })
  .strict();

const positionUpdateSchema = z
  .object({
    serviceId: nonEmptyString,
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    parentId: nonEmptyString.nullable().optional(),
    w: z.number().finite().nullable().optional(),
    h: z.number().finite().nullable().optional(),
  })
  .strict();

export const savePositionsRequestSchema = z
  .object({ positions: z.array(positionUpdateSchema) })
  .strict();

export const fileContentRequestSchema = z
  .object({ path: z.string(), content: z.string() })
  .strict();

export const terminalInputRequestSchema = z
  .object({ sessionId: nonEmptyString, data: z.string() })
  .strict();

export type CreateServiceRequest = z.infer<typeof createServiceRequestSchema>;
export type UpdateServiceRequest = z.infer<typeof updateServiceRequestSchema>;
export type AssignServiceLabelsRequest = z.infer<typeof assignServiceLabelsRequestSchema>;
export type CreateLinkRequest = z.infer<typeof createLinkRequestSchema>;
export type UpdateLinkRequest = z.infer<typeof updateLinkRequestSchema>;
export type SavePositionsRequest = z.infer<typeof savePositionsRequestSchema>;
export type PositionUpdate = SavePositionsRequest["positions"][number];
export type TerminalInputRequest = z.infer<typeof terminalInputRequestSchema>;
