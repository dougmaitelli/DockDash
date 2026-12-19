import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceProtocol, ServiceSource, ServiceStatus } from "@shared";

// ── Mock objects created before vi.mock() factories so factories can reference them ──

const mockDb = vi.hoisted(() => ({
  getService: vi.fn(),
  getServices: vi.fn().mockReturnValue([]),
  updateServiceStatus: vi.fn(),
  updateServiceMetadata: vi.fn(),
  addHealthHistory: vi.fn(),
  addResourceStatsHistory: vi.fn(),
}));

const mockDockerService = vi.hoisted(() => ({
  resolveHost: vi.fn(),
  createDockerClientForHost: vi.fn(),
  getContainersStateMap: vi.fn(),
  getContainerForServiceId: vi.fn(),
  getContainerStats: vi.fn(),
}));

const mockNotificationService = vi.hoisted(() => ({
  notify: vi.fn().mockResolvedValue(undefined),
  configured: true,
}));

const mockConfig = vi.hoisted(() => ({
  healthHistoryEnabled: true,
  resourceMonitorEnabled: true,
  cpuSpikeThreshold: 90,
  memorySpikeThreshold: 90,
  spikeDurationThreshold: 0,
}));

const mockSocketObj = vi.hoisted(() => ({
  once: vi.fn(),
  connect: vi.fn(),
  destroy: vi.fn(),
  removeAllListeners: vi.fn(),
}));

const mockAxios = vi.hoisted(() => ({
  get: vi.fn(),
}));

// ── Module mocks (hoisted before any import) ──

vi.mock("axios", () => ({ default: mockAxios }));

vi.mock("net", () => ({
  default: {
    Socket: vi.fn(function () {
      return mockSocketObj;
    }),
  },
}));

vi.mock("@server/lib/config.js", () => ({ config: mockConfig }));
vi.mock("@server/db/serviceRepository.js", () => ({ serviceRepository: mockDb }));
vi.mock("@server/db/historyRepository.js", () => ({ historyRepository: mockDb }));

vi.mock("@server/services/containerRuntime/dockerRuntime.js", () => ({
  dockerRuntime: mockDockerService,
  DOCKER_CONTAINER_STATE: {
    RUNNING: "running",
    EXITED: "exited",
    DEAD: "dead",
    STOPPED: "stopped",
  },
  DOCKER_CONTAINER_DOWN_STATES: ["exited", "dead", "stopped"],
}));

vi.mock("@server/services/notificationService.js", () => ({
  notificationService: mockNotificationService,
}));

vi.mock("@server/i18n/index.js", () => ({ t: vi.fn((key: string) => key) }));

const { healthCheckService } = await import("@server/services/healthCheckService.js");

// ── Helpers ──

function makeNetworkService(overrides: Record<string, unknown> = {}) {
  return {
    id: "svc-net",
    name: "web",
    host: "192.168.1.10",
    ports: [80],
    checkPort: 80,
    source: ServiceSource.NETWORK,
    status: ServiceStatus.UNKNOWN,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeDockerSvc(containerState: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "svc-docker",
    name: "nginx",
    host: "localhost",
    ports: [],
    source: ServiceSource.DOCKER,
    status: ServiceStatus.UNKNOWN,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    metadata: {
      dockerHostId: "testhostid",
      containerName: "nginx",
      imageTag: "1.25",
      ...overrides,
    },
  };
}

// ── Tests ──

describe("HealthCheckService — network service checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationService.notify.mockResolvedValue(undefined);
  });

  afterEach(() => vi.clearAllMocks());

  it("returns UP when HTTP probe succeeds (2xx)", async () => {
    const svc = makeNetworkService();

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 200 });

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.UP);
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-net", ServiceStatus.UP);
  });

  it("returns UP when HTTP probe succeeds with a 3xx status (< 500)", async () => {
    const svc = makeNetworkService();

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 301 });

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.UP);
  });

  it("uses an explicitly configured HTTPS protocol", async () => {
    const svc = makeNetworkService({ protocol: ServiceProtocol.HTTPS, checkPort: 8443 });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 200 });

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.UP);
    expect(mockAxios.get).toHaveBeenCalledWith(
      "https://192.168.1.10:8443",
      expect.objectContaining({ timeout: 1000 }),
    );
  });

  it("falls back to TCP and returns UP when HTTP probe fails but TCP connects", async () => {
    const svc = makeNetworkService({ checkPort: 80 });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockRejectedValue(new Error("connection refused"));

    // TCP socket: trigger "connect" event
    let connectCb: (() => void) | null = null;

    mockSocketObj.once.mockImplementation((event: string, cb: () => void) => {
      if (event === "connect") connectCb = cb;
    });
    mockSocketObj.connect.mockImplementation(() => {
      Promise.resolve().then(() => connectCb?.());
    });

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.UP);
  });

  it("returns DOWN when HTTP probe fails and TCP also fails", async () => {
    const svc = makeNetworkService({ checkPort: 80 });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockRejectedValue(new Error("refused"));

    // TCP socket: trigger "error" event
    let errorCb: (() => void) | null = null;

    mockSocketObj.once.mockImplementation((event: string, cb: () => void) => {
      if (event === "error") errorCb = cb;
    });
    mockSocketObj.connect.mockImplementation(() => {
      Promise.resolve().then(() => errorCb?.());
    });

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.DOWN);
  });

  it("returns UNKNOWN when checkPort is not set", async () => {
    const svc = makeNetworkService({ checkPort: undefined, ports: [] });

    mockDb.getService.mockReturnValue(svc);

    const result = await healthCheckService.checkSingleService("svc-net");

    expect(result).toBe(ServiceStatus.UNKNOWN);
  });

  it("returns null when the service ID is not found", async () => {
    mockDb.getService.mockReturnValue(undefined);

    const result = await healthCheckService.checkSingleService("nonexistent");

    expect(result).toBeNull();
  });
});

describe("HealthCheckService — Docker service checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationService.notify.mockResolvedValue(undefined);
    mockDockerService.resolveHost.mockReturnValue("tcp://docker-host:2375");
    mockDockerService.createDockerClientForHost.mockReturnValue({});
  });

  afterEach(() => vi.clearAllMocks());

  it("returns UP when the container is in 'running' state", async () => {
    const svc = makeDockerSvc("running");

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.getContainersStateMap.mockResolvedValue(
      new Map([
        [
          "nginx",
          { containerId: "c1", state: "running", imageTag: "1.25", imageDigest: undefined },
        ],
      ]),
    );

    const result = await healthCheckService.checkSingleService("svc-docker");

    expect(result).toBe(ServiceStatus.UP);
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-docker", ServiceStatus.UP);
  });

  it("returns DOWN when the container is in 'exited' state", async () => {
    const svc = makeDockerSvc("exited");

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.getContainersStateMap.mockResolvedValue(
      new Map([
        ["nginx", { containerId: "c1", state: "exited", imageTag: "1.25", imageDigest: undefined }],
      ]),
    );

    const result = await healthCheckService.checkSingleService("svc-docker");

    expect(result).toBe(ServiceStatus.DOWN);
  });

  it("returns DOWN when the container is not found in the state map", async () => {
    const svc = makeDockerSvc("running");

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.getContainersStateMap.mockResolvedValue(new Map());

    const result = await healthCheckService.checkSingleService("svc-docker");

    expect(result).toBe(ServiceStatus.DOWN);
  });

  it("returns UNKNOWN when dockerHostId or containerName is not set", async () => {
    const svc = makeDockerSvc("running", { dockerHostId: undefined, containerName: undefined });

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.resolveHost.mockReturnValue(undefined);

    const result = await healthCheckService.checkSingleService("svc-docker");

    expect(result).toBe(ServiceStatus.UNKNOWN);
  });

  it("returns UNKNOWN (not DOWN) when the Docker host is unreachable", async () => {
    const svc = makeDockerSvc("running");

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.getContainersStateMap.mockRejectedValue(new Error("ECONNREFUSED"));

    const result = await healthCheckService.checkSingleService("svc-docker");

    expect(result).toBe(ServiceStatus.UNKNOWN);
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-docker", ServiceStatus.UNKNOWN);
  });

  it("keeps the digest of an unchanged container across a failed inspection, but not after recreation", async () => {
    mockDb.getService.mockReturnValue(
      makeDockerSvc("running", {
        containerId: "c1",
        image: "nginx",
        imageDigest: "digest",
        hasUpdate: true,
      }),
    );
    const poll = async (id: string, digest: string | null | undefined) => {
      mockDockerService.getContainersStateMap.mockResolvedValue(
        new Map([
          [
            "nginx",
            {
              containerId: id,
              state: "running",
              image: "nginx",
              imageTag: "1.25",
              imageDigest: digest,
            },
          ],
        ]),
      );
      await healthCheckService.checkSingleService("svc-docker");

      return mockDb.updateServiceMetadata.mock.lastCall?.[1];
    };

    expect(await poll("c1", null)).not.toHaveProperty("imageDigest");
    expect(await poll("c1", "digest")).toHaveProperty("imageDigest", "digest");
    expect(await poll("c1", undefined)).toHaveProperty("imageDigest", undefined);
    expect(await poll("c2", null)).toHaveProperty("imageDigest", undefined);
  });

  it("passes the observed image identity to the repository after a redeploy", async () => {
    const svc = {
      ...makeDockerSvc("running"),
      metadata: {
        dockerHostId: "testhostid",
        containerName: "nginx",
        imageTag: "1.25",
        hasUpdate: true,
        latestVersion: "1.26",
      },
    };

    mockDb.getService.mockReturnValue(svc);
    mockDockerService.getContainersStateMap.mockResolvedValue(
      new Map([
        [
          "nginx",
          { containerId: "c1", state: "running", imageTag: "1.26", imageDigest: undefined },
        ],
      ]),
    );

    await healthCheckService.checkSingleService("svc-docker");

    expect(mockDb.updateServiceMetadata).toHaveBeenCalledWith(
      "svc-docker",
      expect.objectContaining({ containerId: "c1", imageTag: "1.26", imageDigest: undefined }),
    );
  });
});

describe("HealthCheckService — status-change notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationService.notify.mockResolvedValue(undefined);
    mockAxios.get.mockResolvedValue({ status: 200 });
  });

  it("sends a 'down' notification when status transitions from UP to DOWN", async () => {
    const svc = makeNetworkService({ status: ServiceStatus.UP });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 503 });

    // TCP also fails
    let errorCb: (() => void) | null = null;

    mockSocketObj.once.mockImplementation((event: string, cb: () => void) => {
      if (event === "error") errorCb = cb;
    });
    mockSocketObj.connect.mockImplementation(() => {
      Promise.resolve().then(() => errorCb?.());
    });

    await healthCheckService.checkSingleService("svc-net");

    expect(mockNotificationService.notify).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "failure",
    );
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-net", ServiceStatus.DOWN);
  });

  it("sends a 'recovered' notification when status transitions from DOWN to UP", async () => {
    const svc = makeNetworkService({ status: ServiceStatus.DOWN });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 200 });

    await healthCheckService.checkSingleService("svc-net");

    expect(mockNotificationService.notify).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "success",
    );
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-net", ServiceStatus.UP);
  });

  it("does not send a notification when the status is unchanged", async () => {
    const svc = makeNetworkService({ status: ServiceStatus.UP });

    mockDb.getService.mockReturnValue(svc);
    mockAxios.get.mockResolvedValue({ status: 200 });

    await healthCheckService.checkSingleService("svc-net");

    expect(mockNotificationService.notify).not.toHaveBeenCalled();
    expect(mockDb.updateServiceStatus).toHaveBeenCalledWith("svc-net", ServiceStatus.UP);
  });
});

describe("HealthCheckService.checkAllServices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.healthHistoryEnabled = true;
    mockNotificationService.notify.mockResolvedValue(undefined);
  });

  it("returns { updated, errors } counts after checking all services", async () => {
    const svc1 = makeNetworkService({ id: "s1", status: ServiceStatus.DOWN });
    const svc2 = makeNetworkService({ id: "s2", host: "10.0.0.1", status: ServiceStatus.UP });

    mockDb.getServices.mockReturnValue([svc1, svc2]);
    mockDb.getService.mockImplementation((id: string) => [svc1, svc2].find((s) => s.id === id));

    mockAxios.get.mockResolvedValue({ status: 200 });

    const result = await healthCheckService.checkAllServices();

    // svc1 was DOWN, now UP → updated++; svc2 stays UP → no change
    expect(result.updated).toBeGreaterThanOrEqual(1);
    expect(result.errors).toBe(0);
  });

  it("limits concurrent service health checks", async () => {
    const services = Array.from({ length: 21 }, (_, i) =>
      makeNetworkService({ id: `svc-${i}`, host: `192.168.1.${i + 1}` }),
    );
    let active = 0;
    let maxActive = 0;
    let release: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockDb.getServices.mockReturnValue(services);
    mockAxios.get.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await gate;
      active--;

      return { status: 200 };
    });

    const check = healthCheckService.checkAllServices();

    await expect.poll(() => active).toBe(20);
    expect(mockAxios.get).toHaveBeenCalledTimes(20);
    release!();
    await check;

    expect(maxActive).toBe(20);
    expect(mockAxios.get).toHaveBeenCalledTimes(21);
  });
});

describe("HealthCheckService — grouped status notifications", () => {
  function setupCycle(entries: { name: string; previous: ServiceStatus; state: string }[]) {
    const services = entries.map(({ name, previous }) => ({
      ...makeDockerSvc(""),
      id: name,
      name,
      status: previous,
      metadata: { dockerHostId: "testhostid", containerName: name },
    }));

    mockDb.getServices.mockReturnValue(services);
    mockDockerService.resolveHost.mockReturnValue("tcp://host:2375");
    mockDockerService.createDockerClientForHost.mockReturnValue({});
    mockDockerService.getContainersStateMap.mockResolvedValue(
      new Map(entries.map(({ name, state }) => [name, { state }])),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockNotificationService.configured = true;
    mockNotificationService.notify.mockResolvedValue(undefined);
    mockConfig.healthHistoryEnabled = true;
  });

  it("sends one failure notification listing all down and recovered services", async () => {
    setupCycle([
      { name: "api", previous: ServiceStatus.UP, state: "exited" },
      { name: "db", previous: ServiceStatus.UNKNOWN, state: "exited" },
      { name: "web", previous: ServiceStatus.DOWN, state: "running" },
      { name: "unchanged", previous: ServiceStatus.UP, state: "running" },
      { name: "initial", previous: ServiceStatus.UNKNOWN, state: "running" },
      { name: "unknown", previous: ServiceStatus.DOWN, state: "restarting" },
    ]);

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).toHaveBeenCalledExactlyOnceWith(
      "notifications.serviceStatusChanges",
      "notifications.servicesDown\n- api\n- db\n\nnotifications.servicesRecovered\n- web",
      "failure",
    );
    expect(mockDb.updateServiceStatus).toHaveBeenCalledTimes(6);
    expect(mockDb.addHealthHistory).toHaveBeenCalledTimes(6);
  });

  it("sends one success notification when multiple services recover", async () => {
    setupCycle([
      { name: "api", previous: ServiceStatus.DOWN, state: "running" },
      { name: "db", previous: ServiceStatus.DOWN, state: "running" },
    ]);

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).toHaveBeenCalledExactlyOnceWith(
      "notifications.serviceStatusChanges",
      "notifications.servicesRecovered\n- api\n- db",
      "success",
    );
  });

  it("sends one failure notification when multiple services go down", async () => {
    setupCycle([
      { name: "api", previous: ServiceStatus.UP, state: "exited" },
      { name: "db", previous: ServiceStatus.UP, state: "exited" },
    ]);

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).toHaveBeenCalledExactlyOnceWith(
      "notifications.serviceStatusChanges",
      "notifications.servicesDown\n- api\n- db",
      "failure",
    );
  });

  it("does not notify for unchanged statuses, initial UP, or UNKNOWN", async () => {
    setupCycle([
      { name: "up", previous: ServiceStatus.UP, state: "running" },
      { name: "down", previous: ServiceStatus.DOWN, state: "exited" },
      { name: "initial", previous: ServiceStatus.UNKNOWN, state: "running" },
      { name: "unknown", previous: ServiceStatus.DOWN, state: "restarting" },
    ]);

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).not.toHaveBeenCalled();
  });

  it("does not send when notifications are disabled", async () => {
    setupCycle([
      { name: "api", previous: ServiceStatus.UP, state: "exited" },
      { name: "db", previous: ServiceStatus.DOWN, state: "running" },
    ]);
    mockNotificationService.configured = false;

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).not.toHaveBeenCalled();
    expect(mockDb.updateServiceStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps persistence and cycle results intact when delivery fails, without leaking into the next cycle", async () => {
    setupCycle([
      { name: "api", previous: ServiceStatus.UP, state: "exited" },
      { name: "db", previous: ServiceStatus.UP, state: "exited" },
    ]);
    mockNotificationService.notify.mockRejectedValueOnce(new Error("Apprise unavailable"));

    await expect(healthCheckService.checkAllServices()).resolves.toEqual({ updated: 2, errors: 0 });
    expect(mockDb.updateServiceStatus).toHaveBeenCalledTimes(2);
    expect(mockDb.addHealthHistory).toHaveBeenCalledTimes(2);

    setupCycle([
      { name: "api", previous: ServiceStatus.DOWN, state: "exited" },
      { name: "db", previous: ServiceStatus.DOWN, state: "exited" },
    ]);
    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).toHaveBeenCalledTimes(1);
  });
});

describe("HealthCheckService — flag interaction scenarios", () => {
  // Docker service that is currently DOWN so DOWN→UP triggers a status notification.
  function makeDownDockerSvc(id: string) {
    return {
      id,
      name: "nginx",
      host: "localhost",
      ports: [],
      source: ServiceSource.DOCKER,
      status: ServiceStatus.DOWN,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: { dockerHostId: "testhostid", containerName: "nginx", imageTag: "1.25" },
    };
  }

  function setupDockerEnv(svc: ReturnType<typeof makeDownDockerSvc>) {
    mockDb.getServices.mockReturnValue([svc]);
    mockDb.getService.mockReturnValue(svc);
    mockDockerService.resolveHost.mockReturnValue("tcp://host:2375");
    mockDockerService.createDockerClientForHost.mockReturnValue({});
    mockDockerService.getContainersStateMap.mockResolvedValue(
      new Map([["nginx", { state: "running" }]]),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.healthHistoryEnabled = true;
    mockNotificationService.configured = true;
    mockNotificationService.notify.mockResolvedValue(undefined);
  });

  it("persists health history when Apprise is disabled", async () => {
    mockNotificationService.configured = false;
    const svc = makeDownDockerSvc("flag-apprise-disabled-history");

    setupDockerEnv(svc);

    await healthCheckService.checkAllServices();

    expect(mockDb.addHealthHistory).toHaveBeenCalledWith(svc.id, ServiceStatus.UP);
  });

  it("skips health history when healthHistoryEnabled is false", async () => {
    mockConfig.healthHistoryEnabled = false;
    const svc = makeDownDockerSvc("flag-history-disabled");

    setupDockerEnv(svc);

    await healthCheckService.checkAllServices();

    expect(mockDb.addHealthHistory).not.toHaveBeenCalled();
  });

  it("sends status notification but not spike notification (resource stats are a separate job)", async () => {
    const svc = makeDownDockerSvc("flag-status-notify");

    setupDockerEnv(svc);

    await healthCheckService.checkAllServices();

    expect(mockNotificationService.notify).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "success",
    );
    expect(mockNotificationService.notify).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "warning",
    );
  });
});
