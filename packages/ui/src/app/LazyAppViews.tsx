import { lazy, Suspense, type ComponentProps } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary.js";

const LazySpaceView = lazy(async () => ({
  default: (await import("../components/SpaceView.js")).SpaceView,
}));
const LazySchedulesView = lazy(async () => ({
  default: (await import("../components/SchedulesView.js")).SchedulesView,
}));
const LazyTodoReviewHubView = lazy(async () => ({
  default: (await import("../components/TodoReviewHubView.js")).TodoReviewHubView,
}));
const LazyLoomWorkbenchV2View = lazy(async () => ({
  default: (await import("../components/LoomWorkbenchV2View.js")).LoomWorkbenchV2View,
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

function ViewLoadingFallback({ label }: { label: string }) {
  return (
    <div className="dp-placeholder" role="status" style={{ padding: 32 }}>
      正在加载{label}…
    </div>
  );
}

export function SpaceView(props: ComponentProps<typeof LazySpaceView>) {
  return (
    <ErrorBoundary variant="panel" resetKey={props.project?.id ?? "space"} title="空间视图加载异常">
      <Suspense fallback={<ViewLoadingFallback label="空间工作台" />}>
        <LazySpaceView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function SchedulesView(props: ComponentProps<typeof LazySchedulesView>) {
  return (
    <ErrorBoundary
      variant="panel"
      resetKey={props.selectedTaskId ?? props.activeView}
      title="定时任务视图加载异常"
    >
      <Suspense fallback={<ViewLoadingFallback label="定时任务" />}>
        <LazySchedulesView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function TodoReviewHubView(props: ComponentProps<typeof LazyTodoReviewHubView>) {
  return (
    <ErrorBoundary
      variant="panel"
      resetKey={props.action?.actionId ?? props.activeCategory}
      title="待办中心加载异常"
    >
      <Suspense fallback={<ViewLoadingFallback label="待办中心" />}>
        <LazyTodoReviewHubView {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function LoomWorkbenchV2View(props: ComponentProps<typeof LazyLoomWorkbenchV2View>) {
  return (
    <ErrorBoundary
      variant="panel"
      resetKey={`${props.subView}:${props.selectedDocId ?? ""}`}
      title="脉络工作台加载异常"
    >
      <Suspense fallback={<ViewLoadingFallback label="脉络工作台" />}>
        <LazyLoomWorkbenchV2View {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function AppPluginsPage(props: ComponentProps<typeof LazyAppPluginsPage>) {
  return (
    <ErrorBoundary variant="panel" resetKey="plugins" title="插件与技能市场加载异常">
      <Suspense fallback={<ViewLoadingFallback label="插件与技能市场" />}>
        <LazyAppPluginsPage {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function SettingsModal(props: ComponentProps<typeof LazySettingsModal>) {
  if (!props.open) return null;
  return (
    <ErrorBoundary variant="panel" resetKey={props.section ?? "settings"} title="设置窗口加载异常">
      <Suspense fallback={null}>
        <LazySettingsModal {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

export function OnboardingWizard(props: ComponentProps<typeof LazyOnboardingWizard>) {
  if (!props.open) return null;
  return (
    <ErrorBoundary variant="panel" resetKey="onboarding" title="引导向导加载异常">
      <Suspense fallback={null}>
        <LazyOnboardingWizard {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}
