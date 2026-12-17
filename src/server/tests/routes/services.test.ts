import express from "express";
import { createHash } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceProtocol, ServiceSource, ServiceStatus } from "@shared";

const mockSvcRepo = vi.hoisted(() => ({
  getServices: vi.fn(),
  getService: vi.fn(),
  getServiceStatuses: vi.fn(),
  saveService: vi.fn(),
  updateService: vi.fn(),
  assignLabels: vi.fn(),
  deleteService: vi.fn(),
  addServiceToDashboard: vi.fn(),
  removeServiceFromDashboard: vi.fn(),
  saveServicePositions: vi.fn(),
  getServicePositions: vi.fn(),
}));

const mockLabelRepo = vi.hoisted(() => ({
  getAll: vi.fn(),
}));

const mockHistRepo = vi.hoisted(() => ({
  getHealthHistory: vi.fn(),
  getResourceHistory: vi.fn(),
}));

const mockHealthCheckService = vi.hoisted(() => ({
  checkSingleService: vi.fn(),
}));

const mockResourceStatsService = vi.hoisted(() => ({
  getLatestStats: vi.fn(),
}));

const mockChangelogService = vi.hoisted(() => ({
  fetchChangelog: vi.fn(),
}));

const mockConfig = vi.hoisted(() => ({
  healthHistoryEnabled: true,
  resourceMonitorEnabled: true,
  dockerHostConfigs: [{ name: "Home", host: "tcp://home.example:2375" }],
}));

const mockLogger = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@server/lib/config.js", () => ({ config: mockConfig }));
vi.mock("@server/db/serviceRepository.js", () => ({
  serviceRepository: mockSvcRepo,
  BatchLabelError: class extends Error {
    constructor(
      message: string,
      public status: number,
      public serviceIds: string[],
    ) {
      super(message);
    }
  },
}));
vi.mock("@server/db/labelRepository.js", () => ({ labelRepository: mockLabelRepo }));
vi.mock("@server/db/historyRepository.js", () => ({ historyRepository: mockHistRepo }));
vi.mock("@server/services/healthCheckService.js", () => ({
  healthCheckService: mockHealthCheckService,
}));
vi.mock("@server/services/resourceStatsService.js", () => ({
  resourceStatsService: mockResourceStatsService,
}));
vi.mock("@server/services/changelogService.js", () => ({
  changelogService: mockChangelogService,
}));
vi.mock("@server/lib/logService.js", () => ({ logger: mockLogger }));

const routerModule = await import("@server/routes/services.js");
const { BatchLabelError } = await import("@server/db/serviceRepository.js");

const app = express();

app.use(express.json());
app.use("/api", routerModule.default);

const makeService = (overrides = {}) => ({
  id: "svc-1",
  name: "My Service",
  host: "192.168.1.1",
  ports: [80],
  checkPort: null,
  source: ServiceSource.NETWORK,
  status: ServiceStatus.UNKNOWN,
  metadata: {},
  labels: [],
  onDashboard: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

describe("POST /api/services/labels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("assigns labels in a single repository operation and returns updated services", async () => {
    mockSvcRepo.assignLabels.mockReturnValue([makeService({ labels: ["Production"] })]);
    const response = await request(app)
      .post("/api/services/labels")
      .send({ serviceIds: ["svc-1", "svc-1"], labels: [" Production "] });

    expect(response.status).toBe(200);
    expect(response.body[0].labels).toEqual(["Production"]);
    expect(mockSvcRepo.assignLabels).toHaveBeenCalledExactlyOnceWith(["svc-1"], ["Production"]);
    expect(mockHealthCheckService.checkSingleService).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { serviceIds: [], labels: ["A"] },
    { serviceIds: [""], labels: ["A"] },
    { serviceIds: ["svc-1"], labels: [] },
    { serviceIds: ["svc-1"], labels: [" "] },
    { serviceIds: ["svc-1"], labels: ["A", "a"] },
    { serviceIds: ["svc-1"], labels: ["x".repeat(51)] },
    { serviceIds: ["svc-1"], labels: Array.from({ length: 21 }, (_, i) => `Label ${i}`) },
    { serviceIds: ["svc-1"], labels: ["A"], extra: true },
  ])("rejects invalid request %j before writing", async (body) => {
    const response = await request(app).post("/api/services/labels").send(body);

    expect(response.status).toBe(400);
    expect(mockSvcRepo.assignLabels).not.toHaveBeenCalled();
  });

  it.each([400, 404])(
    "returns repository validation status %i and affected IDs",
    async (status) => {
      mockSvcRepo.assignLabels.mockImplementationOnce(() => {
        throw new BatchLabelError("Invalid batch", status, ["svc-1"]);
      });
      const response = await request(app)
        .post("/api/services/labels")
        .send({ serviceIds: ["svc-1"], labels: ["A"] });

      expect(response.status).toBe(status);
      expect(response.body).toEqual({ error: "Invalid batch", serviceIds: ["svc-1"] });
    },
  );
});

describe("GET /api/labels", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the reusable label catalog", async () => {
    mockLabelRepo.getAll.mockReturnValue(["Backend", "Production"]);

    const res = await request(app).get("/api/labels");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(["Backend", "Production"]);
  });
});

describe("GET /api/services", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 with array from db.getServices()", async () => {
    const services = [makeService()];

    mockSvcRepo.getServices.mockReturnValue(services);

    const res = await request(app).get("/api/services");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(services);
  });

  it("adds the configured Docker host name without mutating the stored service", async () => {
    const dockerHostId = createHash("sha256")
      .update("tcp://home.example:2375")
      .digest("hex")
      .slice(0, 16);
    const service = makeService({
      source: ServiceSource.DOCKER,
      metadata: { dockerHostId, containerName: "web" },
    });

    mockSvcRepo.getServices.mockReturnValue([service]);

    const res = await request(app).get("/api/services");

    expect(res.body[0].sourceName).toBe("Home");
    expect(service).not.toHaveProperty("sourceName");
  });

  it("uses the Kubernetes context as the runtime name", async () => {
    const service = makeService({
      source: ServiceSource.KUBERNETES,
      metadata: { clusterId: "cluster-id", kubernetesContext: "production" },
    });

    mockSvcRepo.getServices.mockReturnValue([service]);

    const res = await request(app).get("/api/services");

    expect(res.body[0].sourceName).toBe("production");
    expect(service).not.toHaveProperty("sourceName");
  });
});

describe("GET /api/serviceStatuses", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.resourceMonitorEnabled = false;
  });

  it("returns 200 with base statuses when resourceMonitorEnabled is false", async () => {
    const statuses = [{ id: "svc-1", status: ServiceStatus.UP, metadata: {} }];

    mockSvcRepo.getServiceStatuses.mockReturnValue(statuses);

    const res = await request(app).get("/api/serviceStatuses");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(statuses);
    expect(mockResourceStatsService.getLatestStats).not.toHaveBeenCalled();
  });

  it("merges cached stats from health check service when resourceMonitorEnabled is true", async () => {
    const statuses = [{ id: "svc-1", status: ServiceStatus.UP, metadata: {} }];

    mockSvcRepo.getServiceStatuses.mockReturnValue(statuses);
    mockResourceStatsService.getLatestStats.mockReturnValue(
      new Map([["svc-1", { cpuPercent: 30, memoryPercent: 50 }]]),
    );
    mockConfig.resourceMonitorEnabled = true;

    const res = await request(app).get("/api/serviceStatuses");

    expect(res.status).toBe(200);
    expect(res.body[0]).toMatchObject({ id: "svc-1", cpuPercent: 30, memoryPercent: 50 });
  });

  it("omits resource fields for services not in the stats cache", async () => {
    const statuses = [{ id: "svc-1", status: ServiceStatus.UP, metadata: {} }];

    mockSvcRepo.getServiceStatuses.mockReturnValue(statuses);
    mockResourceStatsService.getLatestStats.mockReturnValue(new Map());
    mockConfig.resourceMonitorEnabled = true;

    const res = await request(app).get("/api/serviceStatuses");

    expect(res.status).toBe(200);
    expect(res.body[0].cpuPercent).toBeUndefined();
    expect(res.body[0].memoryPercent).toBeUndefined();
  });
});

describe("GET /api/services/:id", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 when service found", async () => {
    const service = makeService();

    mockSvcRepo.getServices.mockReturnValue([service]);

    const res = await request(app).get("/api/services/svc-1");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(service);
  });

  it("returns 404 when service not found", async () => {
    mockSvcRepo.getServices.mockReturnValue([]);

    const res = await request(app).get("/api/services/nonexistent");

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty("error");
  });
});

describe("POST /api/services", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    { hasUpdate: true },
    { currentVersion: "1.0" },
    { latestVersion: "2.0" },
    { latestDigest: "sha256:new" },
    { versionRetryAt: 1234567890 },
    { updateCheckedAt: "now" },
  ])("rejects client-owned update evidence %j before saving", async (metadata) => {
    await request(app)
      .post("/api/services")
      .send({ name: "web", host: "localhost", source: ServiceSource.DOCKER, metadata })
      .expect(400);
    expect(mockSvcRepo.saveService).not.toHaveBeenCalled();
  });

  it("returns 201 with valid body { name, host }", async () => {
    const saved = makeService({ name: "New Service", host: "10.0.0.1" });

    mockSvcRepo.saveService.mockReturnValue(saved);
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app)
      .post("/api/services")
      .send({ name: "New Service", host: "10.0.0.1" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(saved);
  });

  it("uses repository defaults and logs a rejected background health check", async () => {
    const saved = makeService();

    mockSvcRepo.saveService.mockReturnValue(saved);
    mockHealthCheckService.checkSingleService.mockRejectedValue("probe failed");

    const res = await request(app).post("/api/services").send({ name: "Svc", host: "host" });

    await vi.waitFor(() =>
      expect(mockLogger.error).toHaveBeenCalledWith("Health check failed: probe failed"),
    );
    expect(res.status).toBe(201);
    expect(mockSvcRepo.saveService).toHaveBeenCalledWith({
      name: "Svc",
      host: "host",
      protocol: undefined,
      ports: [],
      checkPort: undefined,
      source: ServiceSource.NETWORK,
      metadata: {},
      labels: undefined,
    });
  });

  it("forwards labels when creating a service", async () => {
    mockSvcRepo.saveService.mockReturnValue(makeService({ labels: ["Production"] }));
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app)
      .post("/api/services")
      .send({ name: "Svc", host: "host", labels: ["Production"] });

    expect(res.status).toBe(201);
    expect(mockSvcRepo.saveService).toHaveBeenCalledWith(
      expect.objectContaining({ labels: ["Production"] }),
    );
  });

  it("returns 400 when name missing", async () => {
    const res = await request(app).post("/api/services").send({ host: "10.0.0.1" });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when host missing", async () => {
    const res = await request(app).post("/api/services").send({ name: "Svc" });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when ports contains invalid value", async () => {
    const res = await request(app)
      .post("/api/services")
      .send({ name: "Svc", host: "10.0.0.1", ports: [99999] });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 400 when checkPort is invalid", async () => {
    const res = await request(app)
      .post("/api/services")
      .send({ name: "Svc", host: "10.0.0.1", checkPort: 0 });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  it("accepts an optional service protocol", async () => {
    const saved = makeService({ protocol: ServiceProtocol.HTTPS });

    mockSvcRepo.saveService.mockReturnValue(saved);
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app).post("/api/services").send({
      name: "Secure Service",
      host: "secure.example.com",
      protocol: ServiceProtocol.HTTPS,
    });

    expect(res.status).toBe(201);
    expect(mockSvcRepo.saveService).toHaveBeenCalledWith(
      expect.objectContaining({ protocol: ServiceProtocol.HTTPS }),
    );
  });
});

describe("PUT /api/services/:id", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 with valid update", async () => {
    const updated = makeService({ name: "Updated" });

    mockSvcRepo.updateService.mockReturnValue(updated);
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app).put("/api/services/svc-1").send({ name: "Updated" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(updated);
  });

  it("returns 404 when service not found (db.updateService throws)", async () => {
    mockSvcRepo.updateService.mockImplementation(() => {
      throw new Error("Service not found");
    });

    const res = await request(app).put("/api/services/nonexistent").send({ name: "X" });

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty("error");
  });

  it("logs a rejected background health check without failing the response", async () => {
    mockSvcRepo.updateService.mockReturnValue(makeService({ name: "Updated" }));
    mockHealthCheckService.checkSingleService.mockRejectedValue(new Error("probe failed"));

    const res = await request(app).put("/api/services/svc-1").send({ name: "Updated" });

    await vi.waitFor(() =>
      expect(mockLogger.error).toHaveBeenCalledWith("Health check failed: probe failed"),
    );
    expect(res.status).toBe(200);
  });

  it("serializes non-Error repository failures", async () => {
    mockSvcRepo.updateService.mockImplementation(() => {
      throw "missing";
    });

    const res = await request(app).put("/api/services/svc-1").send({ name: "Updated" });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "missing" });
  });

  it("returns 400 when name is empty string", async () => {
    const res = await request(app).put("/api/services/svc-1").send({ name: "" });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  it("clears an optional service protocol", async () => {
    mockSvcRepo.updateService.mockReturnValue(makeService({ protocol: null }));
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app).put("/api/services/svc-1").send({ protocol: null });

    expect(res.status).toBe(200);
    expect(mockSvcRepo.updateService).toHaveBeenCalledWith(
      "svc-1",
      expect.objectContaining({ protocol: null }),
    );
  });

  it("forwards an explicit empty label list", async () => {
    mockSvcRepo.updateService.mockReturnValue(makeService({ labels: [] }));
    mockHealthCheckService.checkSingleService.mockResolvedValue(undefined);

    const res = await request(app).put("/api/services/svc-1").send({ labels: [] });

    expect(res.status).toBe(200);
    expect(mockSvcRepo.updateService).toHaveBeenCalledWith(
      "svc-1",
      expect.objectContaining({ labels: [] }),
    );
  });
});

describe("DELETE /api/services/:id", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200", async () => {
    mockSvcRepo.deleteService.mockReturnValue(undefined);

    const res = await request(app).delete("/api/services/svc-1");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });
});

describe("POST /api/services/:id/dashboard", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 when service exists", async () => {
    mockSvcRepo.getService.mockReturnValue(makeService());
    mockSvcRepo.addServiceToDashboard.mockReturnValue(undefined);

    const res = await request(app).post("/api/services/svc-1/dashboard");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });

  it("returns 404 when service not found", async () => {
    mockSvcRepo.getService.mockReturnValue(undefined);

    const res = await request(app).post("/api/services/nonexistent/dashboard");

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty("error");
  });
});

describe("DELETE /api/services/:id/dashboard", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200", async () => {
    mockSvcRepo.removeServiceFromDashboard.mockReturnValue(undefined);

    const res = await request(app).delete("/api/services/svc-1/dashboard");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });
});

describe("POST /api/positions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 with valid positions array", async () => {
    mockSvcRepo.saveServicePositions.mockReturnValue(undefined);
    mockSvcRepo.getServicePositions.mockReturnValue([{ serviceId: "svc-1", x: 10, y: 20 }]);

    const res = await request(app)
      .post("/api/positions")
      .send({ positions: [{ serviceId: "svc-1", x: 10, y: 20 }] });

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("positions");
  });

  it("returns 400 when positions is not an array", async () => {
    const res = await request(app).post("/api/positions").send({ positions: "invalid" });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty("error");
  });
});

describe("GET /api/services/:id/health-history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.healthHistoryEnabled = true;
  });

  it("returns 403 when healthHistoryEnabled is false", async () => {
    mockConfig.healthHistoryEnabled = false;

    const res = await request(app).get("/api/services/svc-1/health-history");

    expect(res.status).toBe(403);
    expect(res.body).toHaveProperty("error");
  });

  it("returns 200", async () => {
    mockHistRepo.getHealthHistory.mockReturnValue([]);

    const res = await request(app).get("/api/services/svc-1/health-history");

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });

  it("clamps bucket count and applies a minimum day count", async () => {
    mockHistRepo.getHealthHistory.mockReturnValue([]);

    await request(app).get("/api/services/svc-1/health-history?days=-5&buckets=999");

    expect(mockHistRepo.getHealthHistory).toHaveBeenCalledWith("svc-1", 1, 200);
  });
});

describe("GET /api/services/:id/resource-history", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.resourceMonitorEnabled = true;
  });

  it("returns 403 when resource monitoring is disabled", async () => {
    mockConfig.resourceMonitorEnabled = false;

    const res = await request(app).get("/api/services/svc-1/resource-history");

    expect(res.status).toBe(403);
    expect(mockHistRepo.getResourceHistory).not.toHaveBeenCalled();
  });

  it("uses default query values and returns repository history", async () => {
    mockHistRepo.getResourceHistory.mockReturnValue([{ timestamp: "now", cpuPercent: 5 }]);

    const res = await request(app).get("/api/services/svc-1/resource-history");

    expect(res.status).toBe(200);
    expect(mockHistRepo.getResourceHistory).toHaveBeenCalledWith("svc-1", 7, 80);
    expect(res.body).toHaveLength(1);
  });
});

describe("GET /api/services/:id/changelog", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns 200 when service found", async () => {
    mockSvcRepo.getService.mockReturnValue(makeService());
    mockChangelogService.fetchChangelog.mockResolvedValue({ available: false, reason: "No repo" });

    const res = await request(app).get("/api/services/svc-1/changelog");

    expect(res.status).toBe(200);
  });

  it("returns 404 when service not found", async () => {
    mockSvcRepo.getService.mockReturnValue(undefined);

    const res = await request(app).get("/api/services/nonexistent/changelog");

    expect(res.status).toBe(404);
    expect(res.body).toHaveProperty("error");
  });
});
