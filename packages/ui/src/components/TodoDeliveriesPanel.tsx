import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  CircleCheck,
  Clock3,
  FilePenLine,
  Mail,
  RefreshCw,
  Search,
  Send,
  Undo2,
  X,
} from "lucide-react";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt, DeliveryStatus } from "../../../shared/src/LoomDelivery.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";
import { canRevoke, canVerify, isPluginChannelProposal, itemLabel, time } from "./CoreDeliveryReviewParts.js";
import { FileMenuButton, type FileMenuItem } from "./FileActionMenu.js";
import { useFloatingToast } from "./FloatingToast.js";
import {
  computeTodoCategoryCounts,
  TODO_CATEGORY_LABEL,
  type TodoSidebarCategory,
} from "./TodoReviewHubHelpers.js";
import type { LoomActionItem } from "../../../shared/src/Types.js";

type DeliveryFilter = "all" | "scheduled" | "unverified" | "history";

const FILTER_LABELS: Record<DeliveryFilter, string> = {
  all: "全部记录",
  scheduled: "待执行（可撤回）",
  unverified: "待核实结果",
  history: "已核验与已撤回",
};

const DELIVERY_STATUS_TEXT: Record<DeliveryStatus, string> = {
  authorized: "已授权，等待执行",
  attempting: "正在提交执行",
  accepted: "发信服务器已接受，待核验",
  verified: "已核验完成",
  unknown: "结果待核实",
  rejected: "未获接受",
  expired: "授权时段已过期",
  revoked: "已撤回授权",
  changed: "依据变化，复核未通过",
};

const STATUS_RANK: Record<DeliveryStatus, number> = {
  authorized: 0,
  attempting: 1,
  unknown: 2,
  accepted: 3,
  rejected: 4,
  changed: 5,
  verified: 6,
  revoked: 7,
  expired: 8,
};

export interface TodoDeliveriesPanelProps {
  actions: LoomActionItem[];
  documents?: CoreDocument[];
  nowMs: number;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  onSelectCategory?: (category: TodoSidebarCategory) => void;
  onOpenLoomDoc: (docId: string, anchorId?: string | null) => void;
  onRefresh: () => Promise<void>;
}

export function TodoDeliveriesPanel({
  actions,
  documents = [],
  nowMs,
  searchQuery,
  onSearchQueryChange,
  onSelectCategory,
  onOpenLoomDoc,
  onRefresh,
}: TodoDeliveriesPanelProps) {
  const toast = useFloatingToast();
  const [records, setRecords] = useState<DeliveryReceipt[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [filter, setFilter] = useState<DeliveryFilter>("all");
  const [pendingTickets, setPendingTickets] = useState<string[]>([]);
  const inFlightTicketsRef = useRef(new Set<string>());
  const aliveRef = useRef(true);
  const seqRef = useRef(0);

  const docMap = useMemo(() => new Map(documents.map((d) => [d.id, d])), [documents]);
  const categoryCounts = useMemo(() => computeTodoCategoryCounts(actions, nowMs), [actions, nowMs]);

  const loadReceipts = useCallback(async () => {
    const client = tryGetVeloomClient();
    if (!client) {
      setLoading(false);
      return;
    }
    const reqId = ++seqRef.current;
    try {
      const rows = await client.loom2.core.deliveryList();
      if (!aliveRef.current || seqRef.current !== reqId) return;
      const sorted = [...rows].sort(
        (a, b) =>
          STATUS_RANK[a.status] - STATUS_RANK[b.status] || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      );
      setRecords(sorted);
      setReadError("");
    } catch (e) {
      if (aliveRef.current && seqRef.current === reqId) {
        setReadError(formatIpcError(e, "读取签发与执行记录失败"));
      }
    } finally {
      if (aliveRef.current && seqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    void loadReceipts();
    const client = tryGetVeloomClient();
    const unsubscribe = client
      ? client.loom2.onUpdated(() => {
          void loadReceipts();
        })
      : () => {};
    const onFocus = () => {
      void loadReceipts();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      unsubscribe();
      window.removeEventListener("focus", onFocus);
    };
  }, [loadReceipts]);

  const describeReceipt = useCallback(
    (r: DeliveryReceipt) => {
      const doc = docMap.get(r.item.id);
      const proposal = doc?.proposals.find((p) => p.id === r.item.proposal);
      const pluginChannel = Boolean(doc && proposal && isPluginChannelProposal(doc, proposal));
      const title = proposal
        ? itemLabel(proposal)
        : doc
          ? `${doc.title} · ${pluginChannel ? "外部通道发送" : r.kind === "draft" ? "邮件回复" : "文件修改"}`
          : r.kind === "draft"
            ? "预约/受控邮件回复"
            : "受控工作区文件修改";
      return { doc, proposal, pluginChannel, title };
    },
    [docMap]
  );

  const visibleRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((r) => {
      if (filter === "scheduled" && !canRevoke(r.status)) return false;
      if (filter === "unverified" && !canVerify(r.status)) return false;
      if (filter === "history" && (canRevoke(r.status) || canVerify(r.status))) return false;
      if (!q) return true;
      const { doc, title } = describeReceipt(r);
      const haystack = [
        title,
        doc?.title ?? "",
        r.detail,
        r.pendingSubject ?? "",
        DELIVERY_STATUS_TEXT[r.status],
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [records, filter, searchQuery, describeReceipt]);

  const handleAct = async (r: DeliveryReceipt) => {
    const client = tryGetVeloomClient();
    if (!client || inFlightTicketsRef.current.has(r.ticket)) return;
    inFlightTicketsRef.current.add(r.ticket);
    const revoke = canRevoke(r.status);
    setPendingTickets((prev) => (prev.includes(r.ticket) ? prev : [...prev, r.ticket]));
    try {
      const updated = revoke
        ? await client.loom2.core.deliveryRevoke(r.ticket)
        : await client.loom2.core.deliveryVerify(r.ticket);
      if (aliveRef.current) {
        setRecords((prev) => prev.map((item) => (item.ticket === r.ticket ? updated : item)));
      }
      await onRefresh();
      await loadReceipts();
      if (revoke) {
        if (updated.status === "revoked") {
          toast.success("已撤回签发授权，原草稿已退回待处理列表");
        } else if (updated.status === "attempting") {
          toast.info("该签发已开始提交，无法撤回，请核对执行结果");
        }
      } else {
        toast.info(`最新状态：${DELIVERY_STATUS_TEXT[updated.status]}`);
      }
    } catch (e) {
      toast.error(formatIpcError(e, revoke ? "撤回签发失败，请刷新重试" : "核实回执失败，请查看原位置"));
    } finally {
      inFlightTicketsRef.current.delete(r.ticket);
      if (aliveRef.current) {
        setPendingTickets((prev) => prev.filter((t) => t !== r.ticket));
      }
    }
  };

  const statusMenu: FileMenuItem[] = [
    ...(["open", "snoozed", "closed"] as const).map((key) => ({
      label: `${TODO_CATEGORY_LABEL[key]} ${categoryCounts[key]}`,
      checked: false,
      run: () => onSelectCategory?.(key),
    })),
    null,
    {
      label: `${TODO_CATEGORY_LABEL.deliveries} ${records.length}`,
      checked: true,
      run: () => onSelectCategory?.("deliveries"),
    },
  ];

  return (
    <div className="lv2-page vl-management-page vl-todo-catalog-page">
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="签发与执行记录操作">
        <div className="vl-catalog-start">
          {onSelectCategory ? (
            <FileMenuButton
              label="切换视图"
              className="vl-capsule-pill vl-capsule-identity"
              items={statusMenu}
            >
              <span className="vl-capsule-title">{TODO_CATEGORY_LABEL.deliveries}</span>
              <span className="vl-capsule-count">{visibleRecords.length}</span>
              <ChevronDown size={14} />
            </FileMenuButton>
          ) : (
            <div className="vl-capsule-pill vl-capsule-identity">
              <span className="vl-capsule-title">{TODO_CATEGORY_LABEL.deliveries}</span>
              <span className="vl-capsule-count">{visibleRecords.length}</span>
            </div>
          )}
          <div className="vl-capsule-seg">
            <div className="vl-capsule-seg-track" role="tablist" aria-label="签发记录状态筛选">
              {(Object.keys(FILTER_LABELS) as DeliveryFilter[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={filter === key}
                  className="vl-capsule-seg-btn"
                  onClick={() => setFilter(key)}
                >
                  {FILTER_LABELS[key]}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="vl-catalog-actions">
          <div className="vl-capsule-search">
            <Search size={15} className="vl-capsule-search-icon" />
            <input
              type="text"
              placeholder="搜索收件人、事项或回执状态"
              aria-label="搜索签发与执行记录"
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title="清空搜索"
                aria-label="清空搜索"
                onClick={() => onSearchQueryChange("")}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="vl-capsule-pill vl-capsule-neutral"
            onClick={() => void loadReceipts()}
          >
            <RefreshCw size={14} />
            <span>刷新回执</span>
          </button>
        </div>
      </div>

      {readError && (
        <div className="lc">
          <div className="lc-alert" role="alert">
            <span>{readError}</span>
            <button type="button" className="vl-modal-pill-btn" onClick={() => void loadReceipts()}>
              重试
            </button>
          </div>
        </div>
      )}

      {visibleRecords.length === 0 ? (
        <div className="lv2-todo-stage-wrap">
          <div className="lv2-todo-stage-frame">
            <div className="lv2-empty-stage">
              <Send size={32} />
              <h3>
                {loading
                  ? "正在读取签发与执行记录…"
                  : searchQuery.trim() || filter !== "all"
                    ? "没有符合筛选条件的执行记录"
                    : "暂无受控签发或预约执行记录"}
              </h3>
              <p>在这里可以随时查看预约时段待发送的邮件和待写入的文件修改，并在到期提交前一键撤回授权。</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="lc-scroll">
          <div className="lc-wrap lc" role="list" aria-label="受控签发与执行记录列表">
            {visibleRecords.map((r) => {
              const { doc, pluginChannel, title } = describeReceipt(r);
              const revocable = canRevoke(r.status);
              const verifiable = canVerify(r.status);
              const waiting = pendingTickets.includes(r.ticket);
              const statusLabel = DELIVERY_STATUS_TEXT[r.status];
              return (
                <div key={r.ticket} role="listitem" className="lc-delivery-receipt" data-state={r.status}>
                  <div className="lc-delivery-result">
                    <div className="lc-delivery-title">
                      {pluginChannel ? (
                        <Send size={15} />
                      ) : r.kind === "draft" ? (
                        <Mail size={15} />
                      ) : (
                        <FilePenLine size={15} />
                      )}
                      <b>{title}</b>
                      <small>
                        v{r.item.revision} · 更新于 {time(r.updatedAt)}
                      </small>
                    </div>
                    <strong className="lc-delivery-state">
                      {r.status === "verified" ? (
                        <CircleCheck size={15} />
                      ) : revocable ? (
                        <Clock3 size={15} />
                      ) : (
                        (r.status === "unknown" || r.status === "rejected") && <AlertTriangle size={15} />
                      )}
                      {statusLabel}
                    </strong>
                    {(revocable || r.pendingSubject) && (
                      <small>
                        计划执行窗口：{time(r.notBefore)} 至 {time(r.expiresAt)}（本地时间）
                      </small>
                    )}
                    {r.pendingSubject && (
                      <small>
                        触发条件：仅当「<bdi>{r.pendingSubject}</bdi>」届时仍未提交才执行
                      </small>
                    )}
                    {r.detail && <small>{r.detail}</small>}
                  </div>
                  <div className="lc-row">
                    {doc && (
                      <button
                        type="button"
                        className="vl-modal-pill-btn"
                        onClick={() => onOpenLoomDoc(r.item.id, r.item.proposal)}
                      >
                        <ArrowUpRight size={14} />
                        查看事项
                      </button>
                    )}
                    {(revocable || verifiable) && (
                      <button
                        type="button"
                        className={
                          revocable ? "vl-modal-pill-btn is-primary lc-primary" : "vl-modal-pill-btn"
                        }
                        disabled={waiting}
                        aria-busy={waiting}
                        onClick={() => void handleAct(r)}
                      >
                        {revocable ? <Undo2 size={14} /> : <Search size={14} />}
                        {waiting
                          ? revocable
                            ? "撤回中…"
                            : "核对中…"
                          : revocable
                            ? r.status === "attempting"
                              ? "尝试撤回"
                              : "撤回授权"
                            : pluginChannel
                              ? "核对发送状态"
                              : r.kind === "draft"
                                ? "核对已发送"
                                : "核对原文件"}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
