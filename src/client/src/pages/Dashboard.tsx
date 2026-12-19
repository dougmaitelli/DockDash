import { DashboardCanvas } from "../components/dashboard/DashboardCanvas";
import { useDashboard } from "../hooks/useData";

export default function Dashboard() {
  const {
    allServices,
    services,
    links,
    loading,
    error,
    refresh,
    savePositions,
    addService,
    updateService,
    addLink,
    updateLink,
    removeLink,
    removeService,
    removeFromDashboard,
  } = useDashboard();

  return (
    <div className="p-6 flex-1 flex flex-col gap-5">
      <DashboardCanvas
        allServices={allServices}
        services={services}
        links={links}
        loading={loading}
        error={error}
        refresh={refresh}
        savePositions={savePositions}
        addService={addService}
        updateService={updateService}
        addLink={addLink}
        updateLink={updateLink}
        removeLink={removeLink}
        removeService={removeService}
        removeFromDashboard={removeFromDashboard}
      />
    </div>
  );
}
