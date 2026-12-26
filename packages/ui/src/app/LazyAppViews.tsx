import { lazy, Suspense, type ComponentProps } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { useT } from "./UseLocale.js";

const LazySpaceView = lazy(async () => ({
  default: (await import("../components/SpaceView.js")).SpaceView,
}));
const LazySchedulesView = lazy(async () => ({
  default: (await import("../components/SchedulesView.js")).SchedulesView,
}));
const LazyProactiveAgentView = lazy(async () => ({
  default: (await import("../components/ProactiveAgentView.js")).ProactiveAgentView,
}));
const LazyRightAgentWorkTab = lazy(async () => ({
  default: (await import("../components/RightAgentWorkTab.js")).RightAgentWorkTab,
}));
const LazyAppPluginsPage = lazy(async () => ({
  default: (await import("./AppPluginsPage.js")).AppPluginsPage,
}));
const LazySettingsModal = lazy(async () => ({
  default: (await import("../components/SettingsModal.js")).SettingsModal,
}));
const LazyOnboardingWizard = lazy(async () => ({
  default: (await import("../components/OnboardingWizard.js")).OnboardingWizard,
}));
const LazyTrajectoryView = lazy(async () => ({
  default: (await import("../components/TrajectoryView.js")).TrajectoryView,
}));
const LazyCommandPalette = lazy(async () => ({
  default: (await import("../components/CommandPalette.js")).CommandPalette,
}));
const LazyPersonalSkillEditorModal = lazy(async () => ({
  default: (await import("../components/PersonalSkillEditorModal.js")).PersonalSkillEditorModal,
}));

function ViewLoadingFallback({ label }: { label: string }) {
  const { t } = useT();
  return (
    <div className="dp-placeholder" role="status" style={{ padding: 32 }}>
      {t("ah.lazy.loading", { label })}
    </div>
  );
}

export function SpaceView(props: ComponentProps<typeof LazySpaceView>) {
  const { t } = useT();
  return (
    <ErrorBoundary variant="panel" resetKey={props.project?.id ?? "space"} title={t("ah.err.spaceView")}>
      <Suspense fallback={<ViewLoadingFallback label={t("ah.lazy.spaceWorkbench")} />}>
        <LazySpaceView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function SchedulesView(props: ComponentProps<typeof LazySchedulesView>) {
  const { t } = useT();
  return (
    <ErrorBoundary
      variant="panel"
      resetKey={props.selectedTaskId ?? props.activeView}
      title={t("ah.err.schedulesView")}
    >
      <Suspense fallback={<ViewLoadingFallback label={t("ah.lazy.schedules")} />}>
        <LazySchedulesView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function ProactiveAgentView(props: ComponentProps<typeof LazyProactiveAgentView>) {
  const { t } = useT();
  return (
    <ErrorBoundary variant="panel" resetKey="agent" title={t("ah.err.loomiView")}>
      <Suspense fallback={<ViewLoadingFallback label="Loomi" />}>
        <LazyProactiveAgentView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
export function RightAgentWorkTab(props: ComponentProps<typeof LazyRightAgentWorkTab>) {
  const { t } = useT();
  return (
    <ErrorBoundary
      variant="panel"
      resetKey={props.agent.card?.id ?? props.agent.work?.id ?? "work"}
      title={t("ah.err.workDetail")}
    >
      <Suspense fallback={<ViewLoadingFallback label={t("ah.lazy.workDetail")} />}>
        <LazyRightAgentWorkTab {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function AppPluginsPage(props: ComponentProps<typeof LazyAppPluginsPage>) {
  const { t } = useT();
  return (
    <ErrorBoundary variant="panel" resetKey="plugins" title={t("ah.err.pluginsMarketplace")}>
      <Suspense fallback={<ViewLoadingFallback label={t("ah.lazy.pluginsMarketplace")} />}>
        <LazyAppPluginsPage {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function SettingsModal(props: ComponentProps<typeof LazySettingsModal>) {
  const { t } = useT();
  if (!props.open) return null;
  return (
    <ErrorBoundary variant="panel" resetKey={props.section ?? "settings"} title={t("ah.err.settingsModal")}>
      <Suspense fallback={null}>
        <LazySettingsModal {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function OnboardingWizard(props: ComponentProps<typeof LazyOnboardingWizard>) {
  const { t } = useT();
  if (!props.open) return null;
  return (
    <ErrorBoundary variant="panel" resetKey="onboarding" title={t("ah.err.onboarding")}>
      <Suspense fallback={null}>
        <LazyOnboardingWizard {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function TrajectoryView(props: ComponentProps<typeof LazyTrajectoryView>) {
  const { t } = useT();
  return (
    <ErrorBoundary variant="panel" resetKey="trajectory" title={t("ah.err.timeline")}>
      <Suspense fallback={<ViewLoadingFallback label={t("ah.err.timeline")} />}>
        <LazyTrajectoryView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function CommandPalette(props: ComponentProps<typeof LazyCommandPalette>) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyCommandPalette {...props} />
    </Suspense>
  );
}

export function PersonalSkillEditorModal(props: ComponentProps<typeof LazyPersonalSkillEditorModal>) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyPersonalSkillEditorModal {...props} />
    </Suspense>
  );
}
