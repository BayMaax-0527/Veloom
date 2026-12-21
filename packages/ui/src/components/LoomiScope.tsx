import type { ConnectorReadGrant } from "@veloom/shared/ConnectorReadTypes";
import type { ProjectRecord } from "@veloom/shared/CoreTypes";
import type {
  CoreAutomation,
  CoreOptions,
  CoreSelection,
  CoreState,
  LoomDomain,
  SourceOption,
} from "@veloom/shared/LoomCoreTypes";
import {
  ArrowUpRight,
  CalendarDays,
  ChevronDown,
  CircleDot,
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
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { saveLoomiSelection } from "../app/SaveLoomiSelection.js";
import { Button } from "../primitives/Button.js";
import { Popover } from "../primitives/Popover.js";
import { Switch } from "../primitives/Switch.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { hasSourceGap } from "./CoreOverview.js";
import {
  chooseAccountGrants,
  chooseAutoProjectChats,
  chooseCalendar,
  chooseProject,
  manualOnly,
  selectId,
} from "./CoreSettingsScope.js";
import { cleanConnectorLabel, type ScopeCategory } from "./CoreSettingsSources.js";
import { saveBeforeLoomScopeChange } from "./LoomEditorSaves.js";
import type { InstalledPluginEntry } from "./PluginsSidebar.js";
import styles from "./LoomiScope.module.css";
import { summarizeAddableSources, LoomiScopeAddDrawer } from "./LoomiScopeAddDrawer.js";
import { scopeTime } from "./LoomiScopeDetails.js";
import { permissionReview, type ReadReview, sourceSummary } from "./LoomiScopePermissions.js";

type Refresh = () => Promise<unknown>;

async function flushEditors() {
  if (!(await saveBeforeLoomScopeChange())) throw new Error("还有编辑尚未保存，请先核对后重试。");
}

export function useLoomiChanges(onRefresh: Refresh) {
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
    return commit(() => saveLoomiSelection(options, patch, acceptMissing), done);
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
  grants?: import("@veloom/shared/LoomLite").LiteGrant[];
  snapshot: CoreState | null;
  activeProject?: Pick<ProjectRecord, "id" | "path" | "name"> | null;
  installedPlugins?: readonly InstalledPluginEntry[];
  onOpenPluginDetail?: (itemKey: string) => void;
  busy: boolean;
  changing: boolean;
  run: (op?: "pause" | "resume") => void;
  onRefresh: Refresh;
  onSettings: (tab?: "models" | "sources" | "manage" | "updates" | "records" | "plugins") => void;
  request?: number;
  buttonClassName: string;
  labelClassName?: string;
  loomiName?: string;
};

type Change = {
  options: CoreOptions;
  patch: Partial<CoreSelection>;
  review?: ReadReview;
  approvedPlan?: string;
};

const ALL_CATEGORIES: ScopeCategory[] = ["workspace", "chat", "capture", "mail", "calendar", "plugins"];
const CAPTURE_MODES = ["text", "local", "vision"] as const;
const CAPTURE_LABELS = { text: "仅文字", local: "识字", vision: "识图" } as const;
const CADENCE_ITEMS: Array<{ value: CoreAutomation["cadence"]; label: string }> = [
  { value: "manual", label: "手动" },
  { value: "daily", label: "每日" },
  { value: "weekly", label: "每周" },
];

function cleanReviewTitle(title: string): string {
  // Strip verbose absolute path suffixes in quick review header while keeping human project/account name
  const parts = title.split(" · ");
  if (parts.length === 2 && (parts[1]?.startsWith("/") || parts[1]?.includes(":\\"))) {
    return parts[0]!;
  }
  return cleanConnectorLabel(title);
}

function QuickReviewCard({
  change,
  stale,
  locked,
  onCancel,
  onConfirm,
}: {
  change: Change;
  stale: boolean;
  locked: boolean;
  onCancel: () => void;
  onConfirm: (domain?: LoomDomain) => void;
}) {
  const { review, options } = change;
  const [domain, setDomain] = useState<LoomDomain | undefined>(review?.domain);
  useEffect(() => {
    setDomain(review?.domain);
  }, [review]);

  const describe = (id: string, model?: string) =>
    [options.engines?.find((e) => e.id === id)?.label ?? id, model === "default" ? "默认模型" : model]
      .filter(Boolean)
      .join(" · ");
  const modelText = [
    describe(options.provider, options.model),
    options.defaultReader
      ? "初筛 " + describe(options.defaultReader.provider, options.defaultReader.model)
      : options.lightProvider && "初筛 " + describe(options.lightProvider, options.lightModel),
  ]
    .filter(Boolean)
    .join("，");

  return (
    <div className={styles.reviewCard}>
      {review && (
        <>
          <strong className={styles.reviewTitle}>{cleanReviewTitle(review.title)}</strong>
          <p className={styles.reviewCopy}>{review.detail}</p>
          {domain && review.setDomain && (
            <div className={styles.reviewDomainRow}>
              <span>归属范围</span>
              <div className={styles.segmented} role="group" aria-label="归属">
                {(
                  [
                    { value: "work", label: "工作" },
                    { value: "personal", label: "个人" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={styles.segBtn}
                    aria-pressed={domain === item.value}
                    onClick={() => setDomain(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!review.localOnly && modelText && (
            <p className={styles.reviewMeta}>将由 {modelText} 按工作/个人分区整理。</p>
          )}
        </>
      )}
      {options.scopeIssue && (
        <p className={styles.reviewCopy}>{options.scopeIssue}，确认后将移除失效授权。</p>
      )}
      {stale && (
        <p role="alert" className={styles.reviewCopy}>
          视野已变化，请取消后重新操作。
        </p>
      )}
      <div className={styles.reviewActions}>
        <Button size="sm" variant="ghost" disabled={locked} onClick={onCancel}>
          取消
        </Button>
        <Button size="sm" variant="primary" disabled={locked || stale} onClick={() => onConfirm(domain)}>
          {review ? "确认授权" : "确认移除失效授权"}
        </Button>
      </div>
    </div>
  );
}

export function LoomiScope({
  grants,
  snapshot,
  activeProject,
  installedPlugins,
  onOpenPluginDetail,
  busy,
  changing,
  run,
  onRefresh,
  onSettings,
  request,
  buttonClassName,
  loomiName = "Loomi",
}: ScopeProps) {
  const [open, setOpen] = useState(false);
  const [addingOpen, setAddingOpen] = useState(false);
  const [writeOnlyInstances, setWriteOnlyInstances] = useState<ReadonlySet<string>>(() => new Set());
  const [change, setChange] = useState<Change>();
  const changes = useLoomiChanges(onRefresh);
  const consumed = useRef<number>(0);

  const options = snapshot?.options;
  const enabled = Boolean(options?.enabled);
  const background = snapshot?.background;
  const paused = background?.pausedUntil;
  const rows = ALL_CATEGORIES.map((key) => ({
    key,
    ...(options ? sourceSummary(options, key) : { active: false, status: "" }),
  }));
  const count = !options ? "…" : !enabled ? "关" : rows.filter((r) => r.active).length;
  const missingSources = snapshot?.coverage.filter(hasSourceGap) ?? [];
  const automation = options?.selection.automation ?? manualOnly;
  const ready =
    enabled &&
    !options?.unavailable &&
    Boolean(options?.sources?.some((s) => !s.paused) || snapshot?.coverage.some((c) => !c.paused));
  const locked = changes.saving || changing || changes.outdated;

  function settings(tab?: Parameters<ScopeProps["onSettings"]>[0]) {
    setOpen(false);
    onSettings(tab);
  }

  useEffect(() => {
    if (!request) {
      consumed.current = 0;
    } else if (consumed.current !== request) {
      consumed.current = request;
      setChange(undefined);
      setOpen(true);
    }
  }, [request]);

  useEffect(() => {
    if (!enabled || !open) {
      setChange(undefined);
      if (!open) setAddingOpen(false);
    }
  }, [enabled, open]);

  const addSummary = options
    ? summarizeAddableSources(options, installedPlugins, writeOnlyInstances)
    : { addableCount: 0, restrictedCount: 0 };

  function patch(value: Partial<CoreSelection>) {
    if (!options || !enabled || locked) return;
    const review = permissionReview(options, value);
    if (review || options.scopeIssue) setChange({ options, patch: value, review });
    else void changes.save(options, value);
  }

  function retryGaps() {
    if (!options || !missingSources.length) return;
    const ids = missingSources.slice(0, 160).map((c) => c.source);
    return changes.commit(async () => {
      await flushEditors();
      await getVeloomClient().loom2.core.retry(ids);
    });
  }

  const form = options?.selection;
  const canQuickAddCurrentProject = Boolean(
    enabled &&
      activeProject &&
      options?.projects.some((p) => p.id === activeProject.id) &&
      !form?.projectIds.includes(activeProject.id)
  );

  // Group already-authorized plugin grants cleanly by (instance, account) — zero unconfigured raw hex hashes!
  const authorizedPluginAccounts = (() => {
    if (!options || !form?.connectors?.length) return [];
    const map = new Map<
      string,
      { key: string; title: string; domain: LoomDomain; grants: ConnectorReadGrant[] }
    >();
    for (const g of form.connectors) {
      const k = `${g.instance}::${g.account}`;
      const existing = map.get(k);
      if (existing) {
        existing.grants.push(g);
        if (g.domain !== "personal") existing.domain = "work";
      } else {
        const rawLabel = options.connectors?.find((c) => c.instance === g.instance)?.label ?? g.account;
        const baseName = cleanConnectorLabel(rawLabel);
        const title = baseName && baseName !== g.account ? `${baseName} · ${g.account}` : g.account;
        map.set(k, { key: k, title, domain: g.domain, grants: [g] });
      }
    }
    return [...map.values()];
  })();

  const hasExternalRows = Boolean(
    options &&
      (options.mail.length > 0 || (options.calendars?.length ?? 0) > 0 || authorizedPluginAccounts.length > 0)
  );

  const statusLabel = !enabled
    ? "已停用"
    : paused
      ? "暂停至 " + scopeTime(paused)
      : busy
        ? "整理中"
        : background?.running
          ? "运行中"
          : "待机";

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      ariaLabel={`${loomiName} 视野`}
      panelClassName={styles.panel}
      trigger={({ toggle, open: visible, ...aria }) => (
        <button
          type="button"
          className={buttonClassName}
          onClick={toggle}
          aria-label={"视野 " + count}
          data-active={visible || undefined}
          data-tooltip={!options ? "视野" : !enabled ? "视野（未启用）" : `视野（已启用 ${count} 类）`}
          data-tooltip-align="end"
          {...aria}
        >
          <CircleDot size={16} strokeWidth={1.75} aria-hidden />
        </button>
      )}
    >
      <div className={styles.head}>
        <div className={styles.titleWrap}>
          <h3>{loomiName} 视野</h3>
          {options && (
            <span className={styles.statusBadge}>
              <span
                className={styles.statusDot}
                data-active={Boolean(enabled && !paused && (busy || background?.running)) || undefined}
              />
              <span>{statusLabel}</span>
            </span>
          )}
        </div>

        <div className={styles.headActions}>
          {options && enabled && (background?.running || (paused && background?.userPaused)) && (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={locked}
              onClick={() => run(paused ? "resume" : "pause")}
              aria-label={paused ? "恢复自动更新" : "暂停自动更新 1 小时"}
              data-tooltip={paused ? "恢复自动更新" : "暂停 1 小时"}
            >
              {paused ? <Play size={13} aria-hidden /> : <Pause size={13} aria-hidden />}
            </button>
          )}
          {options && enabled && (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={!busy && (locked || !ready)}
              onClick={() => run()}
              aria-label={busy ? "停止更新" : "立即更新"}
              data-tooltip={busy ? "停止更新" : "立即更新"}
            >
              {busy ? <Square size={12} aria-hidden /> : <RefreshCw size={13} aria-hidden />}
            </button>
          )}
          <Switch
            size="sm"
            aria-label={`启用 ${loomiName}`}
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
        </div>
      </div>

      {changes.error && (
        <div role="alert" className={styles.alertStrip}>
          <span className={styles.noticeText}>{changes.error}</span>
          <button
            type="button"
            className={styles.stripAction}
            onClick={changes.refresh}
            disabled={changes.saving}
          >
            刷新
          </button>
        </div>
      )}

      {!options || !snapshot || !form ? (
        <button
          type="button"
          className={styles.footerLink}
          onClick={changes.refresh}
          disabled={changes.saving}
        >
          重新加载视野
        </button>
      ) : (
        <>
          {ready && options.automationReview && !options.scopeIssue && (
            <div className={styles.noticeStrip}>
              <span className={styles.noticeText}>
                <span className={styles.warnDot} />
                <span>模型已变更，需确认自动整理</span>
              </span>
              <button
                type="button"
                className={styles.stripAction}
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
                核对并恢复
              </button>
            </div>
          )}

          {enabled && options.scopeIssue && (
            <div className={styles.alertStrip}>
              <span className={styles.noticeText}>{options.scopeIssue}</span>
              <button
                type="button"
                className={styles.stripAction}
                disabled={locked}
                onClick={() => patch({})}
              >
                核对
              </button>
            </div>
          )}

          {enabled && options.unavailable && (
            <div className={styles.alertStrip}>
              <span className={styles.noticeText}>{options.unavailable}</span>
              <button type="button" className={styles.stripAction} onClick={() => settings("models")}>
                模型设置
              </button>
            </div>
          )}

          {enabled && missingSources.length > 0 && (
            <div className={styles.noticeStrip}>
              <span className={styles.noticeText}>
                <span className={styles.warnDot} />
                <span>{missingSources.length} 个来源未完整读取</span>
              </span>
              <button
                type="button"
                className={styles.stripAction}
                disabled={busy || locked || Boolean(options.unavailable)}
                aria-label={`补查 ${Math.min(missingSources.length, 160)} 个来源`}
                onClick={() => void retryGaps()}
              >
                补查
              </button>
            </div>
          )}

          {enabled && grants?.length ? (
            <details className={styles.grants}>
              <summary>持续委托与临时关注 · {grants.length}</summary>
              {grants.map(({ id, kind, title, domain, detail, until }) => {
                const action = kind === "temporary" ? "停止关注" : "撤销委托";
                return (
                  <div className={styles.row} key={id}>
                    <div className={styles.grantInfo}>
                      <span>{title}</span>
                      <small>{detail}</small>
                      <small>
                        {domain === "work" ? "工作" : "个人"} ·{" "}
                        {until <= Date.now() ? "正在收尾" : "至 " + scopeTime(new Date(until).toISOString())}
                      </small>
                    </div>
                    <button
                      type="button"
                      className={styles.stripAction}
                      aria-label={action + " " + title}
                      disabled={changes.saving}
                      onClick={() =>
                        void changes.commit(async () => {
                          await getVeloomClient().loom2.core.lite({ op: "revokeGrant", id, kind, domain });
                        })
                      }
                    >
                      {action}
                    </button>
                  </div>
                );
              })}
            </details>
          ) : null}

          {enabled && change && (
            <QuickReviewCard
              change={change}
              locked={locked}
              stale={
                options.revision !== change.options.revision ||
                options.scopeIssue !== change.options.scopeIssue ||
                options.automationReview !== change.options.automationReview
              }
              onCancel={() => setChange(undefined)}
              onConfirm={(chosenDomain) => {
                const extra =
                  chosenDomain && change.review?.setDomain ? change.review.setDomain(chosenDomain) : {};
                if (change.approvedPlan) {
                  void changes.commit(
                    () => saveLoomiSelection(change.options, {}, false, change.approvedPlan),
                    () => setChange(undefined)
                  );
                } else {
                  void changes.save(change.options, { ...change.patch, ...extra }, true, () =>
                    setChange(undefined)
                  );
                }
              }}
            />
          )}

          {!enabled ? (
            <div className={styles.disabledHint}>
              开启后即可在此一键勾选允许 {loomiName} 读取的项目、速记与账号。
            </div>
          ) : (
            <fieldset className={styles.details} disabled={locked}>
              {canQuickAddCurrentProject && activeProject && (
                <div className={styles.quickStrip}>
                  <span className={styles.noticeText}>当前项目「{activeProject.name}」未纳入</span>
                  <button
                    type="button"
                    className={styles.stripAction}
                    onClick={() => patch(chooseProject(form, activeProject.id, true))}
                  >
                    纳入视野
                  </button>
                </div>
              )}

              <div className={styles.cardGroup}>
                {options.projects.map((p) => {
                  const checked = form.projectIds.includes(p.id);
                  const office = Boolean(form.officeProjectIds?.includes(p.id));
                  const isPersonal = Boolean(form.personalProjectIds?.includes(p.id));
                  return (
                    <div key={p.id} className={styles.row} data-on={checked || undefined}>
                      <div className={styles.rowLead} title={p.path}>
                        <Folder size={15} className={styles.rowIcon} aria-hidden />
                        <span className={styles.rowTitle}>{p.name}</span>
                      </div>
                      <div className={styles.rowTrail}>
                        {checked && (
                          <>
                            <button
                              type="button"
                              className={styles.microTag}
                              aria-pressed={office}
                              aria-label={p.name + "读取 Office 和 PDF 正文"}
                              data-tooltip={office ? "已包含 Office / PDF 正文" : "点击同时读取 Office / PDF"}
                              onClick={() =>
                                patch({
                                  officeProjectIds: selectId(form.officeProjectIds, p.id, !office),
                                })
                              }
                            >
                              文档
                            </button>
                            <button
                              type="button"
                              className={styles.microTag}
                              data-lit="true"
                              aria-label={p.name + "归属"}
                              data-tooltip="点击切换工作/个人归属"
                              onClick={() =>
                                patch({
                                  personalProjectIds: selectId(form.personalProjectIds, p.id, !isPersonal),
                                })
                              }
                            >
                              {isPersonal ? "个人" : "工作"}
                            </button>
                          </>
                        )}
                        <Switch
                          size="sm"
                          aria-label={p.name}
                          checked={checked}
                          onCheckedChange={(next) => patch(chooseProject(form, p.id, next))}
                        />
                      </div>
                    </div>
                  );
                })}

                <div className={styles.row} data-on={form.captures || undefined}>
                  <div className={styles.rowLead} title="工作与个人速记">
                    <Inbox size={15} className={styles.rowIcon} aria-hidden />
                    <span className={styles.rowTitle}>速记与收集</span>
                  </div>
                  <div className={styles.rowTrail}>
                    {form.captures && (
                      <button
                        type="button"
                        className={styles.microTag}
                        data-lit="true"
                        aria-label={`${loomiName} 记录读取范围`}
                        data-tooltip="点击切换附件读取方式（仅文字 / 本机识字 / 模型识图）"
                        onClick={() => {
                          const cur = form.captureAttachments ?? "text";
                          const nextMode =
                            CAPTURE_MODES[(CAPTURE_MODES.indexOf(cur) + 1) % CAPTURE_MODES.length]!;
                          patch({
                            captureAttachments: nextMode === "text" ? undefined : nextMode,
                          });
                        }}
                      >
                        {CAPTURE_LABELS[form.captureAttachments ?? "text"]}
                      </button>
                    )}
                    <Switch
                      size="sm"
                      aria-label="工作和个人速记"
                      checked={form.captures}
                      onCheckedChange={(next) => patch({ captures: next, captureAttachments: undefined })}
                    />
                  </div>
                </div>

                <div className={styles.row} data-on={Boolean(form.autoProjectChats) || undefined}>
                  <div
                    className={styles.rowLead}
                    title={`自动纳入已授权项目中开启了 ${loomiName} 引用的对话（仅读取你输入的文字）`}
                  >
                    <MessagesSquare size={15} className={styles.rowIcon} aria-hidden />
                    <span className={styles.rowTitle}>项目内对话</span>
                  </div>
                  <div className={styles.rowTrail}>
                    <Switch
                      size="sm"
                      aria-label="自动纳入已授权项目的对话"
                      checked={Boolean(form.autoProjectChats)}
                      onCheckedChange={(next) => patch(chooseAutoProjectChats(form, next))}
                    />
                  </div>
                </div>
              </div>

              {hasExternalRows && (
                <div className={styles.cardGroup}>
                  {options.mail.map((m) => {
                    const checked = !m.unavailable && form.mailIds.includes(m.id);
                    return (
                      <div key={m.id} className={styles.row} data-on={checked || undefined}>
                        <div className={styles.rowLead} title={m.unavailable || m.email}>
                          <Mail size={15} className={styles.rowIcon} aria-hidden />
                          <span className={styles.rowTitle}>{m.name}</span>
                        </div>
                        <div className={styles.rowTrail}>
                          <Switch
                            size="sm"
                            aria-label={m.name + " · " + m.email}
                            disabled={Boolean(m.unavailable)}
                            checked={checked}
                            onCheckedChange={(next) => patch({ mailIds: selectId(form.mailIds, m.id, next) })}
                          />
                        </div>
                      </div>
                    );
                  })}

                  {(options.calendars ?? []).map((c) => {
                    const checked = Boolean(form.calendarIds?.includes(c.id));
                    const busyOnly = Boolean(form.busyCalendarIds?.includes(c.id));
                    return (
                      <div key={c.id} className={styles.row} data-on={checked || undefined}>
                        <div className={styles.rowLead}>
                          <CalendarDays size={15} className={styles.rowIcon} aria-hidden />
                          <span className={styles.rowTitle}>{c.name}</span>
                        </div>
                        <div className={styles.rowTrail}>
                          {checked && (
                            <button
                              type="button"
                              className={styles.microTag}
                              data-lit="true"
                              aria-label={c.name + "读取方式"}
                              data-tooltip={
                                busyOnly
                                  ? "仅本机比对忙闲，点击切换为读取详情"
                                  : "允许整理日程详情，点击切回仅忙闲"
                              }
                              onClick={() => patch(chooseCalendar(form, c.id, true, !busyOnly))}
                            >
                              {busyOnly ? "忙闲" : "详情"}
                            </button>
                          )}
                          <Switch
                            size="sm"
                            aria-label={c.name}
                            checked={checked}
                            onCheckedChange={(next) =>
                              patch(chooseCalendar(form, c.id, next, c.domain === "personal"))
                            }
                          />
                        </div>
                      </div>
                    );
                  })}

                  {authorizedPluginAccounts.map((acc) => (
                    <div key={acc.key} className={styles.row} data-on="true">
                      <div className={styles.rowLead}>
                        <Plug size={15} className={styles.rowIcon} aria-hidden />
                        <span className={styles.rowTitle}>{acc.title}</span>
                      </div>
                      <div className={styles.rowTrail}>
                        <button
                          type="button"
                          className={styles.microTag}
                          data-lit="true"
                          aria-label={acc.title + "归属"}
                          data-tooltip="点击切换工作/个人归属"
                          onClick={() =>
                            patch(
                              chooseAccountGrants(
                                form,
                                acc.grants,
                                true,
                                acc.domain === "personal" ? "work" : "personal"
                              )
                            )
                          }
                        >
                          {acc.domain === "personal" ? "个人" : "工作"}
                        </button>
                        <Switch
                          size="sm"
                          aria-label={acc.title}
                          checked
                          onCheckedChange={(next) => {
                            if (!next) patch(chooseAccountGrants(form, acc.grants, false));
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className={styles.cadenceBar}>
                <span className={styles.cadenceLabel}>自动整理</span>
                <div className={styles.cadenceRight}>
                  <div className={styles.segmented} role="group" aria-label="定期整理">
                    {CADENCE_ITEMS.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={styles.segBtn}
                        aria-pressed={automation.cadence === item.value}
                        onClick={() => {
                          if (automation.cadence !== item.value) {
                            patch({
                              automation: {
                                ...automation,
                                cadence: item.value,
                              },
                            });
                          }
                        }}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={styles.livePill}
                    aria-pressed={automation.events}
                    aria-label="变化时自动整理"
                    data-tooltip="来源有新变化时自动增量整理"
                    onClick={() =>
                      patch({
                        automation: {
                          ...automation,
                          events: !automation.events,
                        },
                      })
                    }
                  >
                    实时
                  </button>
                </div>
              </div>
            </fieldset>
          )}

          {enabled && addingOpen && (
            <LoomiScopeAddDrawer
              options={options}
              locked={locked}
              installedPlugins={installedPlugins}
              writeOnlyInstances={writeOnlyInstances}
              onMarkWriteOnly={(inst) =>
                setWriteOnlyInstances((prev) => {
                  const next = new Set(prev);
                  next.add(inst);
                  return next;
                })
              }
              onPatch={patch}
              onOpenPluginDetail={
                onOpenPluginDetail
                  ? (itemKey) => {
                      setOpen(false);
                      onOpenPluginDetail(itemKey);
                    }
                  : undefined
              }
              onOpenMarketplace={() => settings("plugins")}
            />
          )}

          <div className={styles.footer}>
            {enabled ? (
              <button
                type="button"
                className={styles.footerLink}
                aria-expanded={addingOpen}
                onClick={() => setAddingOpen((v) => !v)}
              >
                {addingOpen ? <ChevronDown size={13} aria-hidden /> : <Plus size={13} aria-hidden />}
                <span>{addingOpen ? "收起添加" : "添加来源"}</span>
                {!addingOpen && addSummary.addableCount > 0 && (
                  <span className={styles.footerCount}>{addSummary.addableCount}</span>
                )}
              </button>
            ) : (
              <button type="button" className={styles.footerLink} onClick={() => settings("plugins")}>
                <Plus size={13} aria-hidden />
                <span>管理插件</span>
              </button>
            )}
            <button type="button" className={styles.footerLink} onClick={() => settings("models")}>
              <span>更多范围与规则</span>
              <ArrowUpRight size={13} aria-hidden />
            </button>
          </div>
        </>
      )}
    </Popover>
  );
}
