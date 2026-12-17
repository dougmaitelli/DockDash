import { asc, desc, eq, getTableColumns, inArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { v4 as uuidv4 } from "uuid";

import type {
  DashboardData,
  Service,
  ServiceLink,
  ServiceMetadata,
  ServicePosition,
  ServiceStatusItem,
} from "@shared";
import {
  normalizeServiceLabel,
  SERVICE_LABEL_MAX_COUNT,
  ServiceLinkType,
  ServiceSource,
  ServiceStatus,
} from "@shared";
import type {
  CreateLinkRequest,
  CreateServiceRequest,
  PositionUpdate,
  UpdateLinkRequest,
  UpdateServiceRequest,
} from "@shared/requestSchemas.js";

import { orm, sqlite } from "./connection.js";
import { labelRepository } from "./labelRepository.js";
import { serviceLinks, servicePositions, services } from "./schema/index.js";

export class BatchLabelError extends Error {
  constructor(
    message: string,
    public status: number,
    public serviceIds: string[],
  ) {
    super(message);
  }
}

export class ServiceRepository {
  assignLabels(serviceIds: string[], additions: string[]): Service[] {
    return sqlite.transaction(() => {
      const ids = [...new Set(serviceIds)];
      const current = ids.map((id) => this.getService(id));
      const missing = ids.filter((_id, index) => !current[index]);

      if (missing.length)
        throw new BatchLabelError(`Services not found: ${missing.join(", ")}`, 404, missing);

      const updates = current.map((service) => {
        const labels = [...(service!.labels ?? [])];
        const existing = new Set(labels.map(normalizeServiceLabel));

        for (const label of additions) {
          const normalized = normalizeServiceLabel(label);

          if (!existing.has(normalized)) {
            labels.push(label.trim());
            existing.add(normalized);
          }
        }

        return { service: service!, labels };
      });
      const overLimit = updates.filter(({ labels }) => labels.length > SERVICE_LABEL_MAX_COUNT);

      if (overLimit.length) {
        throw new BatchLabelError(
          `Label limit (${SERVICE_LABEL_MAX_COUNT}) exceeded for: ${overLimit.map(({ service }) => service.name).join(", ")}`,
          400,
          overLimit.map(({ service }) => service.id!),
        );
      }

      return updates.map(({ service, labels }) => this.updateService(service.id!, { labels }));
    })();
  }

  saveService(data: CreateServiceRequest): Service {
    const now = new Date().toISOString();

    const service: Service = {
      id: uuidv4(),
      name: data.name,
      host: data.host,
      protocol: data.protocol ?? null,
      ports: data.ports ?? [],
      checkPort: data.checkPort,
      source: data.source ?? ServiceSource.NETWORK,
      status: ServiceStatus.UNKNOWN,
      metadata: data.metadata,
      labels: [],
      createdAt: now,
      updatedAt: now,
    };

    sqlite.transaction(() => {
      orm.insert(services).values(service).run();

      if (data.labels?.length) labelRepository.replaceForService(service.id, data.labels);
    })();

    return this.requireService(service.id);
  }

  updateService(id: string, data: UpdateServiceRequest): Service {
    this.requireService(id);

    sqlite.transaction(() => {
      orm
        .update(services)
        .set({
          name: data.name,
          host: data.host,
          protocol: data.protocol,
          ports: data.ports === null ? [] : data.ports,
          checkPort: data.checkPort,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(services.id, id))
        .run();

      if (data.labels !== undefined) labelRepository.replaceForService(id, data.labels);
    })();

    return this.requireService(id);
  }

  updateServiceMetadata(id: string, patch: Partial<ServiceMetadata>): void {
    const service = this.getService(id);

    if (!service) return;

    const metadata = { ...service.metadata, ...patch };

    // Compare against the current row, not the health job's pre-inspection snapshot.
    if (
      metadata.image !== service.metadata?.image ||
      metadata.imageTag !== service.metadata?.imageTag ||
      metadata.imageDigest !== service.metadata?.imageDigest
    ) {
      // A redeploy of the checked digest makes its release the running version.
      metadata.currentVersion =
        metadata.image === service.metadata?.image &&
        metadata.imageTag === service.metadata?.imageTag &&
        metadata.imageDigest &&
        metadata.imageDigest === service.metadata?.latestDigest
          ? service.metadata.latestVersion
          : undefined;
      metadata.hasUpdate = false;
      delete metadata.latestDigest;
      delete metadata.latestVersion;
      delete metadata.versionRetryAt;
      delete metadata.updateCheckedAt;
    }

    orm
      .update(services)
      .set({
        metadata,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(services.id, id))
      .run();
  }

  updateServiceStatus(id: string, status: ServiceStatus): void {
    orm
      .update(services)
      .set({ status, updatedAt: new Date().toISOString() })
      .where(eq(services.id, id))
      .run();
  }

  getServices(): Service[] {
    const onDashboardIds = new Set(
      orm
        .select({ serviceId: servicePositions.serviceId })
        .from(servicePositions)
        .all()
        .map((r) => r.serviceId),
    );
    const labelsByServiceId = labelRepository.getByServiceId();

    return orm
      .select()
      .from(services)
      .orderBy(asc(services.name))
      .all()
      .map((s) => ({
        ...s,
        labels: labelsByServiceId.get(s.id) ?? [],
        onDashboard: onDashboardIds.has(s.id),
      }));
  }

  getService(id: string): Service | undefined {
    const row = orm.select().from(services).where(eq(services.id, id)).get();

    return row ? { ...row, labels: labelRepository.getForService(id) } : undefined;
  }

  requireService(id: string): Service {
    const service = this.getService(id);

    if (!service) throw new Error("Service not found");

    return service;
  }

  deleteService(id: string): void {
    sqlite.transaction(() => {
      orm.delete(services).where(eq(services.id, id)).run();
      labelRepository.deleteOrphans();
    })();
  }

  saveServicePosition(position: PositionUpdate): void {
    this.saveServicePositions([position]);
  }

  saveServicePositions(positions: PositionUpdate[]): void {
    sqlite.transaction(() => {
      const parents = new Map(
        this.getServicePositions().map((p) => [p.serviceId, p.parentId ?? null]),
      );

      for (const position of positions) {
        parents.set(
          position.serviceId,
          position.parentId === undefined
            ? (parents.get(position.serviceId) ?? null)
            : position.parentId,
        );
      }

      for (const id of parents.keys()) {
        const visited = new Set<string>([id]);
        let parent = parents.get(id);

        while (parent) {
          if (!parents.has(parent)) {
            throw Object.assign(new Error("Parent must be on the dashboard"), { status: 400 });
          }

          if (visited.has(parent)) {
            throw Object.assign(new Error("Dashboard hierarchy cannot contain cycles"), {
              status: 400,
            });
          }

          visited.add(parent);
          parent = parents.get(parent);
        }
      }

      for (const position of positions) this.upsertServicePosition(position);
    })();
  }

  private upsertServicePosition(position: PositionUpdate): void {
    const updates: {
      x?: number;
      y?: number;
      parentId?: string | null;
      w?: number | null;
      h?: number | null;
    } = {};

    if (position.x !== undefined) updates.x = position.x;

    if (position.y !== undefined) updates.y = position.y;

    if (position.parentId !== undefined) updates.parentId = position.parentId;

    if (position.w !== undefined) updates.w = position.w;

    if (position.h !== undefined) updates.h = position.h;

    const insert = orm.insert(servicePositions).values({
      serviceId: position.serviceId,
      x: position.x ?? 0,
      y: position.y ?? 0,
      parentId: position.parentId ?? null,
      w: position.w ?? null,
      h: position.h ?? null,
    });

    if (Object.keys(updates).length === 0) {
      insert.onConflictDoNothing().run();

      return;
    }

    insert
      .onConflictDoUpdate({
        target: servicePositions.serviceId,
        set: updates,
      })
      .run();
  }

  // Adds a service to the dashboard by creating a default position. No-op if
  // the service already has one (preserves existing coords).
  addServiceToDashboard(serviceId: string): void {
    orm
      .insert(servicePositions)
      .values({ serviceId, x: 0, y: 0, parentId: null, w: null, h: null })
      .onConflictDoNothing()
      .run();
  }

  removeServiceFromDashboard(serviceId: string): void {
    sqlite.transaction(() => {
      const children = new Map<string, string[]>();

      for (const position of this.getServicePositions()) {
        if (!position.parentId) continue;

        const siblings = children.get(position.parentId) ?? [];

        siblings.push(position.serviceId);
        children.set(position.parentId, siblings);
      }

      const removed = new Set<string>();
      const pending = [serviceId];

      while (pending.length) {
        const id = pending.pop()!;

        if (removed.has(id)) continue;

        removed.add(id);
        pending.push(...(children.get(id) ?? []));
      }

      orm
        .delete(servicePositions)
        .where(inArray(servicePositions.serviceId, [...removed]))
        .run();
    })();
  }

  getServicePositions(): ServicePosition[] {
    return orm
      .select()
      .from(servicePositions)
      .all()
      .map((p) => ({
        ...p,
        parentId: p.parentId ?? undefined,
        w: p.w ?? undefined,
        h: p.h ?? undefined,
      }));
  }

  getLinks(): ServiceLink[] {
    const source = alias(services, "source_svc");
    const target = alias(services, "target_svc");

    return orm
      .select({
        ...getTableColumns(serviceLinks),
        sourceName: source.name,
        targetName: target.name,
      })
      .from(serviceLinks)
      .innerJoin(source, eq(serviceLinks.sourceId, source.id))
      .innerJoin(target, eq(serviceLinks.targetId, target.id))
      .orderBy(desc(serviceLinks.createdAt))
      .all()
      .map((row) => ({
        ...row,
        label: row.label ?? undefined,
        description: row.description ?? undefined,
        targetPort: row.targetPort ?? undefined,
      }));
  }

  saveLink(data: CreateLinkRequest): ServiceLink {
    const link = {
      id: uuidv4(),
      sourceId: data.sourceId,
      targetId: data.targetId,
      type: data.type ?? ServiceLinkType.COMMUNICATION,
      label: data.label,
      description: data.description,
      targetPort: data.targetPort,
      protocol: data.protocol,
    };

    const result = orm.insert(serviceLinks).values(link).onConflictDoNothing().run();

    if (result.changes === 0) {
      throw new Error("A link between these two services already exists");
    }

    return link;
  }

  updateLink(id: string, data: UpdateLinkRequest): ServiceLink {
    const result = orm
      .update(serviceLinks)
      .set({
        label: data.label,
        type: data.type,
        description: data.description,
        targetPort: data.targetPort,
        protocol: data.protocol,
      })
      .where(eq(serviceLinks.id, id))
      .run();

    if (result.changes === 0) throw new Error("Link not found");

    const row = orm.select().from(serviceLinks).where(eq(serviceLinks.id, id)).get()!;

    return {
      ...row,
      label: row.label ?? undefined,
      description: row.description ?? undefined,
      targetPort: row.targetPort ?? undefined,
    };
  }

  deleteLink(id: string): void {
    orm.delete(serviceLinks).where(eq(serviceLinks.id, id)).run();
  }

  getLinksForService(serviceId: string): ServiceLink[] {
    return orm
      .select()
      .from(serviceLinks)
      .where(or(eq(serviceLinks.sourceId, serviceId), eq(serviceLinks.targetId, serviceId)))
      .orderBy(desc(serviceLinks.createdAt))
      .all()
      .map((row) => ({
        ...row,
        label: row.label ?? undefined,
        description: row.description ?? undefined,
        targetPort: row.targetPort ?? undefined,
      }));
  }

  getDashboardData(): DashboardData {
    const positionMap = new Map(this.getServicePositions().map((p) => [p.serviceId, p]));
    const links = this.getLinks();

    // Only services explicitly added to the dashboard (i.e. that have a position) are returned.
    return {
      services: this.getServices()
        .filter((s) => positionMap.has(s.id ?? ""))
        .map((service) => ({ ...service, position: positionMap.get(service.id ?? "") ?? null })),
      links,
    };
  }

  getServiceStatuses(): ServiceStatusItem[] {
    return orm
      .select({ id: services.id, status: services.status, metadata: services.metadata })
      .from(services)
      .all()
      .map((row) => ({
        id: row.id,
        status: row.status,
        metadata: {
          imageTag: row.metadata?.imageTag,
          currentVersion: row.metadata?.currentVersion,
          hasUpdate: row.metadata?.hasUpdate,
          latestVersion: row.metadata?.latestVersion,
          latestDigest: row.metadata?.latestDigest,
        },
      }));
  }
}

export const serviceRepository = new ServiceRepository();
