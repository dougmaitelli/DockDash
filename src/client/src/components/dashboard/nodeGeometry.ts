import type { ServiceWithPosition } from "@shared";

// React Flow requires parents before children. Drop invalid parent references
// here so neither React Flow nor the edge router traverses a stored cycle.
export function orderFlowServices(services: ServiceWithPosition[]): ServiceWithPosition[] {
  const byId = new Map(services.map((service) => [service.id, service]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const ordered: ServiceWithPosition[] = [];

  function visit(service: ServiceWithPosition) {
    const id = service.id!;

    if (done.has(id)) return;

    visiting.add(id);
    const parentId = service.position?.parentId;

    if (parentId && service.position) {
      const parent = byId.get(parentId);

      if (parent && !visiting.has(parentId)) visit(parent);
      else service = { ...service, position: { ...service.position, parentId: undefined } };
    }

    visiting.delete(id);
    done.add(id);
    ordered.push(service);
  }

  services.forEach(visit);

  return ordered;
}
