import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isAxiosError } from "axios";

import type { Service } from "@shared";
import { isContainerService, ServiceSource, ServiceStatus, updateLabel } from "@shared";
import type { UpdateServiceRequest } from "@shared/requestSchemas.js";

import { CertificateHealthDot } from "@/components/CertificateHealthDot";
import { ComposeUpdate } from "@/components/ComposeUpdate";
import { Icons } from "@/components/Icons";
import { PageContainer } from "@/components/PageContainer";
import { PortTag } from "@/components/PortTag";
import { ServiceIcon } from "@/components/ServiceIcon";
import { ServiceLabelInput } from "@/components/ServiceLabelInput";
import type { SortState } from "@/components/Table";
import { FilterHeader, SortHeader } from "@/components/Table";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { cn } from "@/lib/utils";

import { MiniHealthBar } from "../components/HealthHistoryGraph";
import { AddServiceModal } from "../components/modals/AddServiceModal";
import { ServiceDrawer } from "../components/modals/ServiceDrawer";
import { useCertificateHealth } from "../context/CertificateHealthContext";
import { useConfig } from "../context/ConfigContext";
import { useServices } from "../hooks/useData";
import { getServiceLabelColorStyle } from "../lib/serviceLabelColors";

type SourceFilter = "all" | ServiceSource;
type StatusFilter = "all" | ServiceStatus;
type UpdateFilter = "all" | "hasUpdate";

type SortColumn = "name" | "host";

function barColor(pct: number, normalColor: string): string {
  if (pct >= 90) return "var(--accent-red)";

  if (pct >= 75) return "var(--accent-yellow)";

  return normalColor;
}

function MiniResourceBar({
  cpuPercent,
  memoryPercent,
}: {
  cpuPercent?: number;
  memoryPercent?: number;
}) {
  if (cpuPercent === undefined || memoryPercent === undefined) return null;

  return (
    <div className="flex flex-col gap-1 w-full">
      <div className="flex items-center gap-2">
        <span className="text-[0.6rem] text-muted-foreground w-6 shrink-0">CPU</span>
        <div className="flex-1 h-[4px] bg-border rounded-full overflow-hidden">
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{
              width: `${Math.min(100, cpuPercent)}%`,
              background: barColor(cpuPercent, "var(--accent-blue)"),
            }}
          />
        </div>
        <span className="text-[0.6rem] text-muted-foreground w-7 text-right tabular-nums shrink-0">
          {cpuPercent.toFixed(0)}%
        </span>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[0.6rem] text-muted-foreground w-6 shrink-0">MEM</span>
        <div className="flex-1 h-[4px] bg-border rounded-full overflow-hidden">
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{
              width: `${Math.min(100, memoryPercent)}%`,
              background: barColor(memoryPercent, "var(--accent-green)"),
            }}
          />
        </div>
        <span className="text-[0.6rem] text-muted-foreground w-7 text-right tabular-nums shrink-0">
          {memoryPercent.toFixed(0)}%
        </span>
      </div>
    </div>
  );
}

function statusVariant(status: ServiceStatus): "success" | "destructive" | "secondary" {
  if (status === ServiceStatus.UP) return "success";

  if (status === ServiceStatus.DOWN) return "destructive";

  return "secondary";
}

function compareServices(a: Service, b: Service, column: SortColumn): number {
  switch (column) {
    case "name":
      return a.name.localeCompare(b.name);
    case "host":
      return a.host.localeCompare(b.host);
  }
}

function ServiceHost({ service }: { service: Service }) {
  const certificateHealth = useCertificateHealth(service.id);

  return (
    <div className="flex items-center gap-1.5">
      <span className="truncate" title={service.host}>
        {service.host}
      </span>
      <CertificateHealthDot health={certificateHealth} />
    </div>
  );
}

export default function Services() {
  const { t } = useTranslation();
  const config = useConfig();
  const healthHistoryEnabled = config?.healthHistoryEnabled ?? false;
  const resourceMonitorEnabled = config?.resourceMonitorEnabled ?? false;
  const {
    services,
    loading,
    error,
    refresh,
    addService,
    updateService,
    assignLabels: assignServiceLabels,
    removeService,
    addToDashboard,
  } = useServices();

  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [updateFilter, setUpdateFilter] = useState<UpdateFilter>("all");
  const [sort, setSort] = useState<SortState<SortColumn>>({ column: "name", direction: "asc" });
  const [drawerService, setDrawerService] = useState<Service | null>(null);
  const [addingService, setAddingService] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchLabels, setBatchLabels] = useState<string[]>([]);
  const [assigningLabels, setAssigningLabels] = useState(false);
  const [batchError, setBatchError] = useState("");
  const selectedServices = services.filter((service) => service.id && selectedIds.has(service.id));
  const labelSuggestions = [...new Set(services.flatMap((service) => service.labels ?? []))].sort();

  const toggleSelection = (id: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);

      if (next.has(id)) next.delete(id);
      else next.add(id);

      return next;
    });
  };

  const assignLabels = async () => {
    setAssigningLabels(true);
    setBatchError("");
    try {
      await assignServiceLabels(
        selectedServices.map((service) => service.id!),
        batchLabels,
      );
      setSelectedIds(new Set());
      setBatchLabels([]);
    } catch (error) {
      const detail = isAxiosError<{ error?: string }>(error)
        ? error.response?.data?.error
        : undefined;

      setBatchError([t("services.batchLabelError"), detail].filter(Boolean).join(" "));
    } finally {
      setAssigningLabels(false);
    }
  };

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const visible = services.filter((s) => {
      if (sourceFilter !== "all" && s.source !== sourceFilter) return false;

      if (statusFilter !== "all" && s.status !== statusFilter) return false;

      if (updateFilter === "hasUpdate" && !s.metadata?.hasUpdate) return false;

      if (
        q &&
        !s.name.toLowerCase().includes(q) &&
        !s.host.toLowerCase().includes(q) &&
        !s.sourceName?.toLowerCase().includes(q) &&
        !s.labels?.some((label) => label.toLowerCase().includes(q)) &&
        !s.ports.some((p) => String(p).includes(q))
      ) {
        return false;
      }

      return true;
    });
    const sign = sort.direction === "asc" ? 1 : -1;

    return [...visible].sort((a, b) => sign * compareServices(a, b, sort.column));
  }, [services, search, sourceFilter, statusFilter, updateFilter, sort]);

  const handleDrawerSave = async (data: UpdateServiceRequest) => {
    if (!drawerService) return;

    await updateService(drawerService.id!, data);
    setDrawerService(null);
    await refresh();
  };

  const handleDrawerDelete = async () => {
    if (!drawerService) return;

    await removeService(drawerService.id!);
    setDrawerService(null);
  };

  return (
    <PageContainer className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-xl font-semibold text-foreground">
          {t("services.title")}
          <span className="ml-2 text-sm font-normal text-muted-foreground">
            {t("services.count", { count: visible.length })}
          </span>
        </h1>
        <div className="flex items-center gap-2">
          <Button variant="outline" title={t("dashboard.refresh")} onClick={() => refresh()}>
            <Icons.Refresh size={14} />
          </Button>
          <Button variant="outline" onClick={() => setAddingService(true)}>
            <Icons.Plus size={14} />
            {t("dashboard.addService")}
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("services.searchPlaceholder")}
          className="w-64 max-w-full"
        />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span
            className="w-20 shrink-0 whitespace-nowrap text-right text-sm text-muted-foreground tabular-nums"
            aria-live="polite"
          >
            {t("services.selectedCount", { count: selectedServices.length })}
          </span>
          <fieldset disabled={assigningLabels} className="w-72 min-w-0 max-w-full">
            <legend className="sr-only">{t("services.batchLabelsHint")}</legend>
            <ServiceLabelInput
              values={batchLabels}
              suggestions={labelSuggestions}
              onChange={setBatchLabels}
              compact
            />
          </fieldset>
          <Button
            disabled={assigningLabels || selectedServices.length === 0 || batchLabels.length === 0}
            onClick={() => void assignLabels()}
          >
            {t(assigningLabels ? "services.assigningLabels" : "services.assignLabels")}
          </Button>
          <Button
            variant="outline"
            disabled={assigningLabels || selectedServices.length === 0}
            onClick={() => {
              setSelectedIds(new Set());
              setBatchError("");
            }}
          >
            {t("services.clearSelection")}
          </Button>
        </div>
      </div>
      {batchError && (
        <p role="alert" className="text-sm text-destructive">
          {batchError}
        </p>
      )}

      {error && !loading && <p className="text-sm text-destructive">{error}</p>}

      <Card className="w-full min-w-0 overflow-hidden p-0">
        <div className="w-full min-w-0 overflow-x-auto">
          <table className="w-full table-fixed text-sm min-w-[1100px]">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="w-12 px-4 py-2.5">
                  <Checkbox
                    aria-label={t("services.selectAllVisible")}
                    disabled={assigningLabels || visible.length === 0}
                    checked={
                      visible.length > 0 &&
                      visible.every((service) => service.id && selectedIds.has(service.id))
                    }
                    ref={(node) => {
                      if (node)
                        node.indeterminate =
                          visible.some((service) => service.id && selectedIds.has(service.id)) &&
                          !visible.every((service) => service.id && selectedIds.has(service.id));
                    }}
                    onChange={(event) => {
                      const checked = event.target.checked;

                      setSelectedIds((previous) => {
                        const next = new Set(previous);

                        for (const service of visible)
                          if (service.id) {
                            if (checked) next.add(service.id);
                            else next.delete(service.id);
                          }

                        return next;
                      });
                    }}
                  />
                </th>
                <FilterHeader
                  label={t("services.colSource")}
                  width="w-48"
                  value={sourceFilter}
                  onChange={setSourceFilter}
                  filterCycle={[
                    { value: "all" },
                    {
                      value: ServiceSource.DOCKER,
                      title: t("services.filterSourceDocker"),
                    },
                    {
                      value: ServiceSource.NETWORK,
                      title: t("services.filterSourceNetwork"),
                    },
                  ]}
                />
                <SortHeader
                  col="name"
                  label={t("services.colName")}
                  value={sort}
                  onChange={setSort}
                />
                <SortHeader
                  col="host"
                  label={t("services.colHost")}
                  value={sort}
                  onChange={setSort}
                />
                <th className="px-4 py-2.5 font-medium">{t("services.colPorts")}</th>
                <FilterHeader
                  label={t("services.colStatus")}
                  width="w-40"
                  value={statusFilter}
                  onChange={setStatusFilter}
                  filterCycle={[
                    { value: "all" },
                    {
                      value: ServiceStatus.UP,
                      activeClass: "text-success hover:text-success/80",
                      dotClass: "bg-success",
                    },
                    {
                      value: ServiceStatus.DOWN,
                      activeClass: "text-destructive hover:text-destructive/80",
                      dotClass: "bg-destructive",
                    },
                    {
                      value: ServiceStatus.UNKNOWN,
                      activeClass: "text-muted-foreground hover:text-secondary-foreground",
                      dotClass: "bg-muted-foreground",
                    },
                  ]}
                />
                {resourceMonitorEnabled && (
                  <th className="px-4 py-2.5 font-medium w-36">{t("services.colResources")}</th>
                )}
                <FilterHeader
                  label={t("services.colVersion")}
                  width={config?.composeRoot ? "w-48" : undefined}
                  value={updateFilter}
                  onChange={setUpdateFilter}
                  filterCycle={[
                    { value: "all" },
                    {
                      value: "hasUpdate",
                      title: t("services.filterHasUpdate"),
                    },
                  ]}
                />
                <th className="px-4 py-2.5 font-medium">{t("services.colLabels")}</th>
                <th
                  className="px-4 py-2.5 font-medium w-40"
                  aria-label={t("services.colDashboard")}
                />
              </tr>
            </thead>
            <tbody>
              {visible.map((service) => {
                const isContainer = isContainerService(service);
                const sourcePresentation = {
                  [ServiceSource.DOCKER]: {
                    icon: <Icons.Docker size={12} />,
                    label: service.sourceName
                      ? `${t("services.sourceDocker")} · ${service.sourceName}`
                      : t("services.sourceDocker"),
                  },
                  [ServiceSource.KUBERNETES]: {
                    icon: <Icons.Server size={12} />,
                    label: service.sourceName ? `Kubernetes · ${service.sourceName}` : "Kubernetes",
                  },
                  [ServiceSource.NETWORK]: {
                    icon: <Icons.Globe size={12} />,
                    label: t("services.sourceNetwork"),
                  },
                }[service.source];
                const imageTag = service.metadata?.imageTag;
                const hasUpdate = service.metadata?.hasUpdate;

                return (
                  <tr
                    key={service.id}
                    onClick={() => setDrawerService(service)}
                    className={cn(
                      "border-b border-border last:border-b-0 cursor-pointer transition-colors",
                      "hover:bg-primary/5",
                      service.id && selectedIds.has(service.id) && "bg-primary/5",
                    )}
                  >
                    <td className="px-4 py-3" onClick={(event) => event.stopPropagation()}>
                      <Checkbox
                        aria-label={t("services.selectService", { name: service.name })}
                        disabled={assigningLabels || !service.id}
                        checked={!!service.id && selectedIds.has(service.id)}
                        onChange={() => service.id && toggleSelection(service.id)}
                      />
                    </td>
                    <td className="px-4 py-3">
                      <span
                        title={sourcePresentation.label}
                        className="inline-flex max-w-full min-w-0 items-center gap-1.5 px-[6px] py-px rounded text-[0.65rem] bg-warning/10 text-warning"
                      >
                        <span className="shrink-0">{sourcePresentation.icon}</span>
                        <span className="truncate">{sourcePresentation.label}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3 font-medium text-foreground">
                      <span className="flex items-center gap-2 min-w-0" title={service.name}>
                        <ServiceIcon service={service} size={18} />
                        <span className="truncate">{service.name}</span>
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-secondary-foreground">
                      <ServiceHost service={service} />
                    </td>
                    <td className="px-4 py-3">
                      {service.ports.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {service.ports.map((port) => (
                            <PortTag key={port}>:{port}</PortTag>
                          ))}
                        </div>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        {healthHistoryEnabled && <MiniHealthBar serviceId={service.id!} />}
                        <Badge variant={statusVariant(service.status)} className="font-normal">
                          {service.status === ServiceStatus.UP
                            ? t("services.statusUp")
                            : service.status === ServiceStatus.DOWN
                              ? t("services.statusDown")
                              : t("services.statusUnknown")}
                        </Badge>
                      </div>
                    </td>
                    {resourceMonitorEnabled && (
                      <td className="px-4 py-3 w-36">
                        {isContainer && (
                          <MiniResourceBar
                            cpuPercent={service.cpuPercent}
                            memoryPercent={service.memoryPercent}
                          />
                        )}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      {imageTag ? (
                        <div className="inline-flex max-w-full items-center gap-1 whitespace-nowrap">
                          <span
                            title={imageTag}
                            className="inline-block truncate px-1.5 py-px bg-accent-purple/10 text-accent-purple rounded text-[0.65rem] font-mono"
                          >
                            {imageTag}
                          </span>
                          {hasUpdate && (
                            <>
                              <Icons.ArrowRight size={10} className="text-muted-foreground" />
                              <span
                                title={
                                  service.metadata?.latestVersion ?? service.metadata?.latestDigest
                                }
                                className="inline-block truncate px-1.5 py-px bg-warning/10 text-warning border border-warning/30 rounded text-[0.65rem] font-mono"
                              >
                                {updateLabel(service.metadata) ?? t("services.updateBadge")}
                              </span>
                              <ComposeUpdate service={service} />
                            </>
                          )}
                        </div>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                    <td
                      className="px-4 py-3"
                      title={service.labels?.length ? service.labels.join(", ") : undefined}
                    >
                      {service.labels?.length ? (
                        <div className="flex max-w-64 flex-wrap gap-1">
                          {service.labels.slice(0, 3).map((label) => (
                            <Badge
                              key={label.toLocaleLowerCase()}
                              variant="outline"
                              style={getServiceLabelColorStyle(label)}
                              className="max-w-28 truncate font-normal"
                            >
                              {label}
                            </Badge>
                          ))}
                          {service.labels.length > 3 && (
                            <Badge variant="outline" className="font-normal">
                              +{service.labels.length - 3}
                            </Badge>
                          )}
                        </div>
                      ) : (
                        <span className="font-mono text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {service.onDashboard ? (
                        <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                          <Icons.Check size={12} className="shrink-0" />
                          {t("services.onDashboard")}
                        </span>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          title={t("services.addToDashboard")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void addToDashboard(service.id!);
                          }}
                        >
                          <Icons.Plus size={12} />
                          {t("services.addToDashboard")}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {!loading && visible.length === 0 && services.length > 0 && (
          <div className="p-8 text-center text-sm text-muted-foreground">
            {t("services.noResults")}
          </div>
        )}

        {!loading && services.length === 0 && !error && (
          <div className="p-8 text-center">
            <p className="text-sm font-medium text-foreground">{t("services.emptyTitle")}</p>
            <p className="mt-1 text-sm text-muted-foreground">{t("services.emptyMessage")}</p>
          </div>
        )}
      </Card>

      {drawerService && (
        <ServiceDrawer
          service={drawerService}
          onSave={handleDrawerSave}
          onDelete={handleDrawerDelete}
          onClose={() => setDrawerService(null)}
        />
      )}

      {addingService && (
        <AddServiceModal
          onSave={async (data) => {
            await addService({
              ...data,
              source: ServiceSource.NETWORK,
              checkPort: data.checkPort ?? undefined,
            });
            setAddingService(false);
          }}
          onCancel={() => setAddingService(false)}
        />
      )}
    </PageContainer>
  );
}
