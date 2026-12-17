import { useEffect, useRef, useState } from "react";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clock3,
  FileSearch,
  Folder,
  Inbox,
  Mail,
  MessagesSquare,
  Pause,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Square,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import type { CoreOptions, CoreSelection, CoreState, SourceOption } from "@veloom/shared/LoomCoreTypes";
import { formatUserFacingLoomIssue } from "@veloom/shared/LoomIssueFormatter";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveVeloSelection } from "../app/SaveVeloSelection.js";
import { Popover } from "../primitives/Popover.js";
import { Switch } from "../primitives/Switch.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import { manualOnly, sourceGroups } from "./CoreSettingsScope.js";
import { CoreSettingsSources, type ScopeCategory } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import {
  VeloCadence,
  VeloIdentity,
  VeloReadReview,
  VeloSourceActions,
  scopeTime,
} from "./VeloScopeDetails.js";
import {
  categoryNames,
  permissionReview,
  sourceCategory,
  sourceSummary,
  type ReadReview,
} from "./VeloScopePermissions.js";
import styles from "./VeloScope.module.css";

type Refresh = () => Promise<unknown>;

async function flushEditors() {
  if (!(await saveBeforeLoomScopeChange())) throw new Error("还有编辑尚未保存，请先核对后重试。");
}

export function useVeloChanges(onRefresh: Refresh) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [outdated, setOutdated] = useState(false);
  const writing = useRef(false);
  async function commit(action: () => Promise<boolean | void>, done?: () => void) {
    if (writing.current) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      if ((await action()) === false) return;
      done?.();
      try {
        await onRefresh();
        setOutdated(false);
      } catch {
        setOutdated(true);
        setError("无法获取最新状态，请刷新后再操作。");
      }
    } catch (e) {
      setError(formatIpcError(e, "未能更新视野，请核对来源。"));
    } finally {
      setSaving(false);
      writing.current = false;
    }
  }
  function save(
    options: CoreOptions,
    patch: Partial<CoreSelection>,
    acceptMissing = false,
    done?: () => void
  ) {
    return commit(() => saveVeloSelection(options, patch, acceptMissing), done);
  }
  function clear(options: CoreOptions, item: SourceOption) {
    return commit(async () => {
      await flushEditors();
      const result = await getVeloomClient().loom2.core.clearSource(item.source, options.revision);
      return result.cleared;
    });
  }
  function refresh() {
    return commit(async () => {});
  }
  return { save, clear, commit, refresh, saving, error, setError, outdated };
}

type ScopeProps = {
  snapshot: CoreState | null;
  busy: boolean;
  changing: boolean;
  run: (op?: "pause" | "resume") => void;
  onRefresh: Refresh;
  onSettings: (tab?: "models" | "sources" | "manage" | "updates" | "records" | "plugins") => void;
  request?: number;
  buttonClassName: string;
  labelClassName: string;
};

const icons: Record<ScopeCategory, LucideIcon> = {
  workspace: Folder,
  chat: MessagesSquare,
  capture: Inbox,
  mail: Mail,
  calendar: CalendarDays,
  plugins: Plug,
};
const pages = { ...categoryNames, identity: "身份与规则", cadence: "整理频率", coverage: "覆盖与补查" };
type Page = keyof typeof pages;
type Change = {
  options: CoreOptions;
  patch: Partial<CoreSelection>;
  review?: ReadReview;
  approvedPlan?: string;
};
type Changes = ReturnType<typeof useVeloChanges>;

function Coverage({ snapshot, changes, busy }: { snapshot: CoreState; changes: Changes; busy: boolean }) {
  const { coverage, options, progress } = snapshot;
  const missing = coverage.filter(hasSourceGap);
  const batch = missing.slice(0, 160);
  const status = {
    complete: "已读",
    failed: "失败",
    pending: "未读取",
    partial: "有缺口",
    disabled: "未启用",
  };
  function retry(ids: string[], reset?: string) {
    return changes.commit(async () => {
      await flushEditors();
      const core = getVeloomClient().loom2.core;
      if (reset && !(await core.resetSourceClear(reset, options.revision)).reset) return false;
      await core.retry(ids);
    });
  }
  return (
    <>
      <p>仅统计已授权的来源。暂停后保留上次核对结果。</p>
      {!coverage.length && <small>暂无读取记录。</small>}
      {missing.length > 0 && (
        <button
          type="button"
          className={styles.link}
          disabled={busy || !!options.unavailable}
          onClick={() => retry(batch.map((c) => c.source))}
        >
          补查 {batch.length} 个未完成的来源
        </button>
      )}
      {progress?.issues.map((issue, index) => (
        <p key={index}>{formatUserFacingLoomIssue(issue)}</p>
      ))}
      {progress?.status === "cancelled" &&
        progress.previousIssues?.map((issue, index) => (
          <p key={index}>上次未完成 · {formatUserFacingLoomIssue(issue)}</p>
        ))}
      {coverage.map((c) => (
        <div key={c.source} className={styles.section}>
          <div className={styles.split}>
            <strong>{c.label}</strong>
            <small>{c.paused ? "已暂停" : status[c.status]}</small>
          </div>
          {c.from && (
            <small>
              {scopeTime(c.from)} 至 {scopeTime(c.until)}
            </small>
          )}
          <p>
            收到 {c.received} 条 · 已处理 {c.processed}/{c.blocks} 条{c.next ? " · 还有下一页" : ""}
          </p>
          {c.gaps.map((gap, i) => (
            <p key={i}>{gap}</p>
          ))}
          {c.clearedAt && (
            <>
              <p>
                仅纳入 {scopeTime(c.clearedAt)} 清除后新增或修改的内容。
                {c.clearedSkipped ? "已跳过 " + c.clearedSkipped + " 条。" : ""}
              </p>
              <button
                className={styles.link}
                type="button"
                disabled={busy || c.paused || !!options.unavailable}
                onClick={() => retry([c.source], c.source)}
              >
                允许重新读取清除前的原件…
              </button>
            </>
          )}
          {hasSourceGap(c) && missing.length > 1 && (
            <button
              className={styles.link}
              type="button"
              disabled={busy || !!options.unavailable}
              onClick={() => retry([c.source])}
            >
              补查此来源
            </button>
          )}
        </div>
      ))}
      {progress && (
        <div className={styles.section}>
          <strong>最近一次整理 · {scopeTime(progress.finishedAt || progress.startedAt)}</strong>
          <p>
            {progress.calls.length} 次调用 · 已知用量{" "}
            {progress.calls.reduce((n, c) => n + (c.tokens ?? 0), 0).toLocaleString()} tokens
          </p>
          {progress.calls.map((c, i) => (
            <small key={i}>
              {c.reported || "未返回型号"} · {Math.round(c.elapsedMs / 100) / 10} 秒
              {c.error && " · " + formatUserFacingLoomIssue(c.error)}
            </small>
          ))}
        </div>
      )}
    </>
  );
}

function SourcePicker({
  category,
  options,
  patch,
  changes,
  settings,
}: {
  category: ScopeCategory;
  options: CoreOptions;
  patch(value: Partial<CoreSelection>): void;
  changes: Changes;
  settings: ScopeProps["onSettings"];
}) {
  const form = {
    ...options.selection,
    paused: options.selection.paused ?? options.sources?.filter((s) => s.paused).map((s) => s.source),
  };
  const groups = sourceGroups(options.sources?.filter((s) => sourceCategory(s) === category));
  return (
    <div className={styles.picker}>
      <CoreSettingsSources
        form={form}
        options={options}
        patch={patch}
        category={category}
        actions={(id, grant) =>
          groups
            .filter(
              ([s]) =>
                (category === "capture" || s.selectionId === id) &&
                (!grant ||
                  (s.category === grant.kind && s.tool === grant.tool && s.account === grant.account))
            )
            .map((group) => (
              <VeloSourceActions
                key={group[0].source}
                options={options}
                form={form}
                patch={patch}
                group={group}
                disabled={changes.saving}
                clear={(item) => changes.clear(options, item)}
              />
            ))
        }
      />
      {groups.length > 0 && (
        <p>
          暂停会保留已读资料。取消勾选会撤销读取授权，相关资料随即停用。清除还会移除本机相关记录，原件不受影响。
        </p>
      )}
      {["mail", "calendar", "plugins"].includes(category) && (
        <button className={styles.link} type="button" onClick={() => settings("plugins")}>
          <Plus size={14} aria-hidden />
          连接账号
        </button>
      )}
    </div>
  );
}

function focusHeading(header: HTMLHeadingElement | null) {
  if (!header) return;
  header.focus({ preventScroll: true });
  const panel = header.closest('[role="dialog"]');
  if (panel) panel.scrollTop = 0;
}

export function VeloScope({
  snapshot,
  busy,
  changing,
  run,
  onRefresh,
  onSettings,
  request,
  buttonClassName,
  labelClassName,
}: ScopeProps) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Page>();
  const [change, setChange] = useState<Change>();
  const changes = useVeloChanges(onRefresh);
  const consumed = useRef<number>(0);
  const options = snapshot?.options;
  const enabled = !!options?.enabled;
  const background = snapshot?.background;
  const paused = background?.pausedUntil;
  const rows = (Object.keys(icons) as ScopeCategory[]).map((key) => ({
    key,
    ...(options ? sourceSummary(options, key) : { active: false, status: "" }),
  }));
  const count = !options ? "…" : !enabled ? "关" : rows.filter((r) => r.active).length;
  const gaps = snapshot?.coverage.filter(hasSourceGap).length ?? 0;
  const automation = options?.selection.automation ?? manualOnly;
  const cadence =
    [{ manual: "", daily: "每天", weekly: "每周一" }[automation.cadence], automation.events && "变化时"]
      .filter(Boolean)
      .join(" · ") || "手动";
  const ready =
    enabled &&
    !options.unavailable &&
    (options.sources?.some((s) => !s.paused) || snapshot?.coverage.some((c) => !c.paused));
  const locked = changes.saving || changing || changes.outdated;

  function settings(tab?: Parameters<ScopeProps["onSettings"]>[0]) {
    setOpen(false);
    onSettings(tab);
  }
  function navigate(next?: Page) {
    if (!changes.outdated) changes.setError("");
    setChange(undefined);
    setPage(next);
  }
  useEffect(() => {
    if (!request) {
      consumed.current = 0;
    } else if (consumed.current !== request) {
      consumed.current = request;
      setPage(undefined);
      setChange(undefined);
      setOpen(true);
    }
  }, [request]);
  useEffect(() => {
    if (!enabled || !open) {
      setPage(undefined);
      setChange(undefined);
    }
  }, [enabled, open]);
  function patch(value: Partial<CoreSelection>) {
    if (!options || !enabled || locked) return;
    const review = permissionReview(options, value);
    if (review || options.scopeIssue) setChange({ options, patch: value, review });
    else void changes.save(options, value);
  }
  function row(key: Page, Icon: LucideIcon, note: string, active?: boolean) {
    return (
      <button
        key={key}
        type="button"
        className={styles.row}
        onClick={() => navigate(key)}
        disabled={!enabled || changes.saving}
      >
        <Icon size={16} aria-hidden />
        <span>{pages[key]}</span>
        <small data-active={active}>{note}</small>
        <ChevronRight size={14} aria-hidden />
      </button>
    );
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      ariaLabel="Velo 视野"
      panelClassName={styles.panel}
      trigger={({ toggle, open: visible, ...aria }) => (
        <button
          type="button"
          className={buttonClassName}
          onClick={toggle}
          aria-label={"视野 " + count}
          data-active={visible || undefined}
          data-tooltip="Velo 读取范围与计划"
          data-tooltip-align="end"
          {...aria}
        >
          <CircleDot size={15} strokeWidth={1.75} aria-hidden />
          <span className={labelClassName}>视野</span>
          <span>{count}</span>
        </button>
      )}
    >
      <div className={styles.head}>
        {(page || change) && (
          <button
            type="button"
            aria-label="返回"
            disabled={changes.saving}
            onClick={() => navigate(change ? page : undefined)}
          >
            <ChevronLeft size={18} aria-hidden />
          </button>
        )}
        <h3 key={change ? "review" : (page ?? "home")} ref={focusHeading} tabIndex={-1}>
          {change ? "核对授权" : page ? pages[page] : "Velo 视野"}
        </h3>
        {!page && !change && (
          <Switch
            aria-label="启用 Velo"
            checked={enabled}
            disabled={!options || locked || busy}
            onCheckedChange={(next) => {
              if (next) run();
              else
                void changes.commit(async () => {
                  await flushEditors();
                  await getVeloomClient().loom2.core.setEnabled(false);
                });
            }}
          />
        )}
      </div>
      {changes.error && (
        <div role="alert" className={styles.error}>
          {changes.error}
          <button type="button" onClick={changes.refresh} disabled={changes.saving}>
            刷新
          </button>
        </div>
      )}
      {!options || !snapshot ? (
        <button type="button" className={styles.link} onClick={changes.refresh} disabled={changes.saving}>
          重新加载视野
        </button>
      ) : (
        <>
          {!page && !change && (
            <>
              <div className={styles.pause}>
                <small>
                  {!enabled
                    ? "已停用"
                    : paused
                      ? "暂停至 " + scopeTime(paused)
                      : busy
                        ? "正在整理"
                        : background?.running
                          ? "后台运行中"
                          : "后台未运行"}
                </small>
                {enabled && (background?.running || (paused && background?.userPaused)) && (
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => run(paused ? "resume" : "pause")}
                    aria-label={paused ? "恢复自动更新" : "暂停自动更新 1 小时"}
                  >
                    {paused ? <Play size={12} aria-hidden /> : <Pause size={12} aria-hidden />}
                    {paused ? "恢复" : "暂停 1 小时"}
                  </button>
                )}
              </div>
              {ready && options.automationReview && !options.scopeIssue && (
                <button
                  className={styles.review}
                  type="button"
                  disabled={locked}
                  onClick={() =>
                    setChange({
                      options,
                      patch: {},
                      approvedPlan: options.automationReview,
                      review: {
                        title: "恢复自动整理",
                        detail: "模型已变化。确认后会按原有范围和频率继续整理，可能产生费用。",
                      },
                    })
                  }
                >
                  模型已变化 · 核对并恢复自动整理
                </button>
              )}
              {enabled && options.scopeIssue && (
                <button type="button" className={styles.error} disabled={locked} onClick={() => patch({})}>
                  {options.scopeIssue} 核对授权
                </button>
              )}
              {enabled && options.unavailable && (
                <button className={styles.error} type="button" onClick={() => settings("models")}>
                  {options.unavailable} · 模型设置
                </button>
              )}
              <div className={styles.section}>
                {rows.map((r) => row(r.key, icons[r.key], r.status, r.active))}
              </div>
              <div className={styles.section}>
                {row(
                  "identity",
                  UserRound,
                  options.selection.name || options.suggestedIdentity?.name || "核对"
                )}
                {row("cadence", Clock3, cadence)}
                {row("coverage", FileSearch, gaps ? gaps + " 项待查" : snapshot.coverage.length + " 项")}
              </div>
              <div className={styles.footer}>
                <button type="button" className={styles.link} onClick={() => settings("plugins")}>
                  <Plus size={14} aria-hidden />
                  连接账号
                </button>
                <button
                  type="button"
                  className={styles.link}
                  disabled={!busy && (locked || !ready)}
                  onClick={() => run()}
                >
                  {busy ? <Square size={13} aria-hidden /> : <RefreshCw size={13} aria-hidden />}
                  {busy ? "停止更新" : "立即更新"}
                </button>
              </div>
            </>
          )}
          {enabled && (
            <fieldset className={styles.details} disabled={locked}>
              {change && (
                <VeloReadReview
                  change={change}
                  stale={
                    options.revision !== change.options.revision ||
                    options.scopeIssue !== change.options.scopeIssue ||
                    options.automationReview !== change.options.automationReview
                  }
                  cancel={() => navigate(page)}
                  save={(base, value) =>
                    change.approvedPlan
                      ? changes.commit(
                          () => saveVeloSelection(base, {}, false, change.approvedPlan),
                          () => navigate()
                        )
                      : changes.save(base, value, true, () =>
                          navigate(page === "identity" ? undefined : page)
                        )
                  }
                />
              )}
              {page && (
                <div hidden={!!change}>
                  {page === "identity" ? (
                    <VeloIdentity
                      options={options}
                      save={async (base, value) => {
                        if (base.scopeIssue) setChange({ options: base, patch: value });
                        else await changes.save(base, value, false, () => navigate());
                      }}
                    />
                  ) : page === "cadence" ? (
                    <VeloCadence
                      options={options}
                      form={options.selection}
                      patch={patch}
                      status={background}
                    />
                  ) : page === "coverage" ? (
                    <Coverage snapshot={snapshot} changes={changes} busy={busy} />
                  ) : (
                    <SourcePicker
                      category={page}
                      options={options}
                      patch={patch}
                      changes={changes}
                      settings={settings}
                    />
                  )}
                </div>
              )}
            </fieldset>
          )}
        </>
      )}
    </Popover>
  );
}
