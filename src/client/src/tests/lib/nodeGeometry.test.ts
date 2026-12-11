import { expect, it } from "vitest";

import type { ServiceWithPosition } from "@shared";
import { ServiceSource, ServiceStatus } from "@shared";

import { orderFlowServices } from "../../components/dashboard/nodeGeometry";

function node(id: string, parentId?: string): ServiceWithPosition {
  return {
    id,
    name: id,
    host: id,
    ports: [],
    source: ServiceSource.NETWORK,
    status: ServiceStatus.UNKNOWN,
    createdAt: "",
    updatedAt: "",
    position: { serviceId: id, x: 10, y: 20, parentId },
  };
}

it("breaks self-parenting and multi-node cycles before rendering", () => {
  for (const services of [[node("a", "a")], [node("a", "b"), node("b", "a")]]) {
    const ordered = orderFlowServices(services);

    expect(ordered).toHaveLength(services.length);
    expect(ordered[0].position?.parentId).toBeUndefined();

    if (ordered.length > 1) expect(ordered[1].position?.parentId).toBe(ordered[0].id);
  }
});

it("orders nested parents before children without changing valid positions", () => {
  const services = [node("c", "b"), node("b", "a"), node("a")];

  expect(orderFlowServices(services)).toEqual([...services].reverse());
});
