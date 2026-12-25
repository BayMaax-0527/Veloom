import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PlanReviewRequest,
  ProjectRecord,
  ScheduledTaskRecord,
  SearchLocation,
} from "../../../shared/src/Types.js";
import type {
  ArtifactPreviewRequest,
  PlanPreviewRequest,
  SidechatTabRequest,
  SubagentTabRequest,
  WorkbenchTabs,
} from "../components/RightWorkbenchPane.js";
import type { ScheduleSidebarView } from "../components/SchedulesView.js";
import type { AppNavTab } from "./AppTypes.js";

export interface WebUrlRequest {
  url: string;
  seq: number;
}

export function useRightPaneState(activeProjectId: string | null) {
  const [scheduleView, setScheduleView] = useState<ScheduleSidebarView>("all");
  const [scheduleTasks, setScheduleTasks] = useState<ScheduledTaskRecord[]>([]);
  const [selectedScheduleTaskId, setSelectedScheduleTaskId] = useState<string | null>(null);
  const [selectedScheduleRunId, setSelectedScheduleRunId] = useState<string | null>(null);
  const [scheduleCreateSignal, setScheduleCreateSignal] = useState(0);

  useEffect(() => {
    setSelectedScheduleRunId(null);
  }, [activeProjectId]);

  const [showRightPane, setShowRightPane] = useState(false);
  const [requestedFilePath, setRequestedFilePath] = useState<string | null>(null);
  const [requestedFileLine, setRequestedFileLine] = useState<number | null>(null);
  const [requestedFileLocation, setRequestedFileLocation] = useState<SearchLocation | null>(null);
  const [requestedWebUrlQueue, setRequestedWebUrlQueue] = useState<WebUrlRequest[]>([]);
  const webUrlSeqRef = useRef(0);
  const requestedWebUrl = requestedWebUrlQueue[0] ?? null;
  const enqueueWebUrl = useCallback((url: string) => {
    const seq = ++webUrlSeqRef.current;
    setRequestedWebUrlQueue((prev) => [...prev, { url, seq }]);
  }, []);
  const consumeRequestedWebUrl = useCallback((seq?: number) => {
    setRequestedWebUrlQueue((prev) => {
      if (prev.length === 0) return prev;
      if (seq !== undefined) return prev.filter((item) => item.seq !== seq);
      return prev.slice(1);
    });
  }, []);
  const clearRequestedWebUrls = useCallback(() => {
    setRequestedWebUrlQueue([]);
  }, []);
  const [requestedArtifact, setRequestedArtifact] = useState<ArtifactPreviewRequest | null>(null);
  const [requestedPlanReview, setRequestedPlanReview] = useState<PlanPreviewRequest | null>(null);
  const [requestedSidechat, setRequestedSidechat] = useState<SidechatTabRequest | null>(null);
  const [requestedSubagent, setRequestedSubagent] = useState<SubagentTabRequest | null>(null);
  const [activeRightTabId, setActiveRightTabId] = useState<string>("");
  const rightTabsByProject = useRef(new Map<string, WorkbenchTabs>());

  const saveRightTabs = useCallback(
    (state: WorkbenchTabs) => {
      if (activeProjectId) rightTabsByProject.current.set(activeProjectId, state);
      setActiveRightTabId((prev) => (prev === state.activeTabId ? prev : state.activeTabId));
    },
    [activeProjectId]
  );

  return {
    scheduleView,
    setScheduleView,
    scheduleTasks,
    setScheduleTasks,
    selectedScheduleTaskId,
    setSelectedScheduleTaskId,
    selectedScheduleRunId,
    setSelectedScheduleRunId,
    scheduleCreateSignal,
    setScheduleCreateSignal,
    showRightPane,
    setShowRightPane,
    requestedFilePath,
    setRequestedFilePath,
    requestedFileLine,
    setRequestedFileLine,
    requestedFileLocation,
    setRequestedFileLocation,
    requestedWebUrl,
    enqueueWebUrl,
    consumeRequestedWebUrl,
    clearRequestedWebUrls,
    requestedArtifact,
    setRequestedArtifact,
    requestedPlanReview,
    setRequestedPlanReview,
    requestedSidechat,
    setRequestedSidechat,
    requestedSubagent,
    setRequestedSubagent,
    activeRightTabId,
    rightTabsByProject,
    saveRightTabs,
  };
}

export function useRightPaneHandlers(opts: {
  activeProject: ProjectRecord | null;
  setNavTab: (tab: AppNavTab) => Promise<boolean>;
  openSpaceFile: (absPath: string) => void;
  setShowRightPane: React.Dispatch<React.SetStateAction<boolean>>;
  setRequestedFilePath: React.Dispatch<React.SetStateAction<string | null>>;
  setRequestedFileLine: React.Dispatch<React.SetStateAction<number | null>>;
  setRequestedFileLocation: React.Dispatch<React.SetStateAction<SearchLocation | null>>;
  enqueueWebUrl: (url: string) => void;
  setRequestedArtifact: React.Dispatch<React.SetStateAction<ArtifactPreviewRequest | null>>;
  setRequestedPlanReview: React.Dispatch<React.SetStateAction<PlanPreviewRequest | null>>;
  setRequestedSidechat: React.Dispatch<React.SetStateAction<SidechatTabRequest | null>>;
  setRequestedSubagent: React.Dispatch<React.SetStateAction<SubagentTabRequest | null>>;
}) {
  const {
    activeProject,
    setNavTab,
    openSpaceFile,
    setShowRightPane,
    setRequestedFilePath,
    setRequestedFileLine,
    setRequestedFileLocation,
    enqueueWebUrl,
    setRequestedArtifact,
    setRequestedPlanReview,
    setRequestedSidechat,
    setRequestedSubagent,
  } = opts;

  const handleOpenLocalFile = useCallback(
    async (filePath: string, line?: number, location?: SearchLocation) => {
      if (!(await setNavTab("chat"))) return;
      setShowRightPane(true);
      setRequestedFilePath(filePath);
      setRequestedFileLine(line ?? null);
      setRequestedFileLocation(location ?? null);
    },
    [setNavTab, setShowRightPane, setRequestedFilePath, setRequestedFileLine, setRequestedFileLocation]
  );

  const handleOpenWebUrl = useCallback(
    async (url: string) => {
      if (!(await setNavTab("chat"))) return;
      setShowRightPane(true);
      enqueueWebUrl(url);
    },
    [setNavTab, setShowRightPane, enqueueWebUrl]
  );

  useEffect(() => {
    const onOpenWebUrl = (e: Event) => {
      const url = (e as CustomEvent<{ url?: string }>).detail?.url;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) {
        void handleOpenWebUrl(url);
      }
    };
    window.addEventListener("veloom:open-web-url", onOpenWebUrl);
    return () => window.removeEventListener("veloom:open-web-url", onOpenWebUrl);
  }, [handleOpenWebUrl]);

  const handlePreviewArtifact = useCallback(
    async (
      lang: ArtifactPreviewRequest["lang"],
      code: string,
      title?: string,
      location?: ArtifactPreviewRequest["location"]
    ) => {
      if (!(await setNavTab("chat"))) return;
      const normalizedLocation = location ? { owner: location.owner, slot: location.slot } : undefined;
      setShowRightPane(true);
      setRequestedArtifact({ lang, code, title, location: normalizedLocation, seq: Date.now() });
    },
    [setNavTab, setShowRightPane, setRequestedArtifact]
  );

  const handleOpenArtifactInSpace = useCallback(
    (relOrAbsPath: string) => {
      if (!activeProject || !relOrAbsPath.trim()) return;
      const trimmed = relOrAbsPath.trim();
      const absPath = trimmed.startsWith("/")
        ? trimmed
        : `${activeProject.path.replace(/\/$/, "")}/${trimmed.replace(/^\/+/, "")}`;
      openSpaceFile(absPath);
    },
    [activeProject, openSpaceFile]
  );

  const handlePreviewPlanReview = useCallback(
    (review: PlanReviewRequest) => {
      setShowRightPane(true);
      setRequestedPlanReview({
        reviewId: review.id,
        sessionId: review.sessionId,
        summary: review.summary,
        planMarkdown: review.planMarkdown,
        status: review.status,
        seq: Date.now(),
      });
    },
    [setShowRightPane, setRequestedPlanReview]
  );

  const handleOpenSidechatTab = useCallback(
    (sidechatId: string, title?: string, sessionId?: string) => {
      setShowRightPane(true);
      setRequestedSidechat({
        sidechatId,
        sessionId,
        title,
        seq: Date.now(),
      });
    },
    [setShowRightPane, setRequestedSidechat]
  );

  const handleOpenSubagentTab = useCallback(
    (subagentId: string, title?: string, sessionId?: string) => {
      setShowRightPane(true);
      setRequestedSubagent({
        subagentId,
        sessionId,
        title,
        seq: Date.now(),
      });
    },
    [setShowRightPane, setRequestedSubagent]
  );

  return {
    handleOpenLocalFile,
    handleOpenWebUrl,
    handlePreviewArtifact,
    handleOpenArtifactInSpace,
    handlePreviewPlanReview,
    handleOpenSidechatTab,
    handleOpenSubagentTab,
  };
}
