import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  DockerHostHealth,
  KubernetesClusterHealth,
  Service,
  ServiceLink,
  ServicePosition,
  ServiceStatusItem,
} from "@shared";
import type {
  CreateLinkRequest,
  CreateServiceRequest,
  UpdateLinkRequest,
  UpdateServiceRequest,
} from "@shared/requestSchemas.js";

import { dashboardApi, discoveryApi, linkApi, positionApi, serviceApi } from "../services/api";

export function useDiscovery() {
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await serviceApi.getAll();

      setServices(res.data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const removeService = async (id: string) => {
    await serviceApi.delete(id);
    setServices((prev) => prev.filter((s) => s.id !== id));
  };

  const importService = async (data: CreateServiceRequest) => {
    const res = await serviceApi.importService(data);

    setServices((prev) => [...prev, res.data]);

    return res.data;
  };

  return {
    services,
    loading,
    error,
    refresh,
    removeService,
    importService,
  };
}

export function useDockerHealth() {
  const [health, setHealth] = useState<DockerHostHealth[] | null>(null);
  const [loading, setLoading] = useState(true);

  const check = useCallback(async () => {
    try {
      setLoading(true);
      const res = await discoveryApi.dockerHealth();

      setHealth(res.data);
    } catch {
      setHealth([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    check();
  }, [check]);

  return { health, loading, refresh: check };
}

export function useKubernetesHealth() {
  const [health, setHealth] = useState<KubernetesClusterHealth[] | null>(null);

  useEffect(() => {
    discoveryApi
      .kubernetesHealth()
      .then((res) => setHealth(res.data))
      .catch(() => setHealth([]));
  }, []);

  return { health };
}

export function useServices() {
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyStatuses = useCallback(async () => {
    try {
      const res = await dashboardApi.serviceStatuses();
      const statusObj: Record<string, ServiceStatusItem> = {};

      for (const s of res.data) {
        statusObj[s.id] = s;
      }

      setServices((prev) =>
        prev.map((s) => {
          const item = statusObj[s.id!];

          if (!item) return s;

          return {
            ...s,
            status: item.status,
            // Status is a snapshot: missing update fields clear the previous check.
            metadata: {
              ...s.metadata,
              imageTag: item.metadata?.imageTag,
              hasUpdate: item.metadata?.hasUpdate,
              currentVersion: item.metadata?.currentVersion,
              latestVersion: item.metadata?.latestVersion,
              latestDigest: item.metadata?.latestDigest,
            },
            cpuPercent: item.cpuPercent,
            memoryPercent: item.memoryPercent,
          };
        }),
      );
    } catch {
      // ignore
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await serviceApi.getAll();

      setServices(res.data);
      void applyStatuses();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [applyStatuses]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const interval = setInterval(() => void applyStatuses(), 5000);

    return () => clearInterval(interval);
  }, [applyStatuses]);

  const addService = useCallback(async (data: CreateServiceRequest) => {
    const res = await serviceApi.importService(data);

    setServices((prev) => [...prev, res.data]);

    return res.data;
  }, []);

  const updateService = useCallback(async (id: string, data: UpdateServiceRequest) => {
    const res = await serviceApi.update(id, data);

    setServices((prev) => prev.map((s) => (s.id === id ? { ...s, ...res.data } : s)));
  }, []);

  const removeService = useCallback(async (id: string) => {
    await serviceApi.delete(id);
    setServices((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const assignLabels = useCallback(async (serviceIds: string[], labels: string[]) => {
    const res = await serviceApi.assignLabels({ serviceIds, labels });
    const updates = new Map(res.data.map((service) => [service.id, service]));

    setServices((previous) =>
      previous.map((service) => {
        const updated = updates.get(service.id);

        return updated ? { ...service, ...updated } : service;
      }),
    );
  }, []);

  const addToDashboard = useCallback(async (id: string) => {
    await serviceApi.addToDashboard(id);
    setServices((prev) => prev.map((s) => (s.id === id ? { ...s, onDashboard: true } : s)));
  }, []);

  const removeFromDashboard = useCallback(async (id: string) => {
    await serviceApi.removeFromDashboard(id);
    setServices((prev) => prev.map((s) => (s.id === id ? { ...s, onDashboard: false } : s)));
  }, []);

  return {
    services,
    loading,
    error,
    refresh,
    addService,
    updateService,
    assignLabels,
    removeService,
    addToDashboard,
    removeFromDashboard,
  };
}

export function useDashboard() {
  const base = useServices();
  const [positionsById, setPositionsById] = useState<Record<string, ServicePosition>>({});
  const [links, setLinks] = useState<ServiceLink[]>([]);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(true);

  const refreshDashboardExtras = useCallback(async () => {
    setDashboardLoading(true);
    setDashboardError(null);
    try {
      const res = await dashboardApi.get();
      const positions: Record<string, ServicePosition> = {};

      for (const s of res.data.services) {
        if (s.position) positions[s.id!] = s.position;
      }

      setPositionsById(positions);
      setLinks(res.data.links);
    } catch (error) {
      setDashboardError(error instanceof Error ? error.message : String(error));
    } finally {
      setDashboardLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshDashboardExtras();
  }, [refreshDashboardExtras]);

  const refresh = useCallback(async () => {
    await Promise.all([base.refresh(), refreshDashboardExtras()]);
  }, [base, refreshDashboardExtras]);

  const pendingSave = useRef(Promise.resolve());
  const savePositions = useCallback((positions: ServicePosition[]) => {
    // Apply key repeats immediately, but commit them in order so an older
    // request cannot overwrite the final position.
    setPositionsById((previous) => {
      const next = { ...previous };

      for (const position of positions) next[position.serviceId] = position;

      return next;
    });

    pendingSave.current = pendingSave.current.then(async () => {
      try {
        await positionApi.save(
          positions.map((position) => ({
            ...position,
            parentId: position.parentId ?? null,
            w: position.w ?? null,
            h: position.h ?? null,
          })),
        );
      } catch (error) {
        setDashboardError(error instanceof Error ? error.message : String(error));
      }
    });
  }, []);

  const addLink = useCallback(async (data: CreateLinkRequest) => {
    const res = await linkApi.create(data);

    setLinks((prev) => [...prev, res.data]);
  }, []);

  const updateLink = useCallback(async (id: string, data: UpdateLinkRequest) => {
    const res = await linkApi.update(id, data);

    setLinks((prev) => prev.map((l) => (l.id === id ? res.data : l)));
  }, []);

  const removeLink = useCallback(async (id: string) => {
    try {
      await linkApi.delete(id);
      setLinks((prev) => prev.filter((l) => l.id !== id));
    } catch (error) {
      setDashboardError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const services = useMemo(
    () =>
      base.services
        .filter((s) => s.onDashboard)
        .map((s) => ({ ...s, position: positionsById[s.id!] ?? null })),
    [base.services, positionsById],
  );

  return {
    allServices: base.services,
    services,
    links,
    loading: base.loading || dashboardLoading,
    error: base.error ?? dashboardError,
    refresh,
    savePositions,
    addService: base.addService,
    updateService: base.updateService,
    addLink,
    updateLink,
    removeLink,
    removeService: base.removeService,
    removeFromDashboard: base.removeFromDashboard,
  };
}
