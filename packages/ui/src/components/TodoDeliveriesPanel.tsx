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
import type { I18nKey } from "@veloom/shared/I18n.js";
import type { CoreDocument } from "../../../shared/src/LoomCoreTypes.js";
import type { DeliveryReceipt, DeliveryStatus } from "../../../shared/src/LoomDelivery.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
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

const FILTER_LABEL_KEYS: Record<DeliveryFilter, I18nKey> = {
  all: "lt.deliveries.filterAll",
  scheduled: "lt.deliveries.filterScheduled",
  unverified: "lt.deliveries.filterUnverified",
  history: "lt.deliveries.filterHistory",
};

const DELIVERY_STATUS_KEYS: Record<DeliveryStatus, I18nKey> = {
  authorized: "lt.deliveries.stAuthorized",
  attempting: "lt.deliveries.stAttempting",
  accepted: "lt.deliveries.stAccepted",
  verified: "lt.deliveries.stVerified",
  unknown: "lt.deliveries.stUnknown",
  rejected: "lt.deliveries.stRejected",
  expired: "lt.deliveries.stExpired",
  revoked: "lt.deliveries.stRevoked",
  changed: "lt.deliveries.stChanged",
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
  const { t } = useT();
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
        setReadError(formatIpcError(e, t("lt.deliveries.loadFailed")));
      }
    } finally {
      if (aliveRef.current && seqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [t]);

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
          ? `${doc.title} · ${pluginChannel ? t("lt.deliveries.kindPlugin") : r.kind === "draft" ? t("lt.deliveries.kindMail") : t("lt.deliveries.kindFile")}`
          : r.kind === "draft"
            ? t("lt.deliveries.fallbackMail")
            : t("lt.deliveries.fallbackFile");
      return { doc, proposal, pluginChannel, title };
    },
    [docMap, t]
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
        t(DELIVERY_STATUS_KEYS[r.status]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [records, filter, searchQuery, describeReceipt, t]);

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
          toast.success(t("lt.deliveries.revokedToast"));
        } else if (updated.status === "attempting") {
          toast.info(t("lt.deliveries.alreadyAttemptingToast"));
        }
      } else {
        toast.info(t("lt.deliveries.latestStatusToast", { status: t(DELIVERY_STATUS_KEYS[updated.status]) }));
      }
    } catch (e) {
      toast.error(
        formatIpcError(e, revoke ? t("lt.deliveries.revokeFailed") : t("lt.deliveries.verifyFailed"))
      );
    } finally {
      inFlightTicketsRef.current.delete(r.ticket);
      if (aliveRef.current) {
        setPendingTickets((prev) => prev.filter((item) => item !== r.ticket));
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
      <div className="vl-catalog-toolbar" role="toolbar" aria-label={t("lt.deliveries.toolbarAria")}>
        <div className="vl-catalog-start">
          {onSelectCategory ? (
            <FileMenuButton
              label={t("lt.deliveries.switchView")}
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
            <div className="vl-capsule-seg-track" role="tablist" aria-label={t("lt.deliveries.filterAria")}>
              {(Object.keys(FILTER_LABEL_KEYS) as DeliveryFilter[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={filter === key}
                  className="vl-capsule-seg-btn"
                  onClick={() => setFilter(key)}
                >
                  {t(FILTER_LABEL_KEYS[key])}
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
              placeholder={t("lt.deliveries.searchPlaceholder")}
              aria-label={t("lt.deliveries.searchAria")}
              value={searchQuery}
              onChange={(e) => onSearchQueryChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="vl-capsule-search-clear"
                title={t("lt.common.clearSearch")}
                aria-label={t("lt.common.clearSearch")}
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
            <span>{t("lt.deliveries.refresh")}</span>
          </button>
        </div>
      </div>

      {readError && (
        <div className="lc">
          <div className="lc-alert" role="alert">
            <span>{readError}</span>
            <button type="button" className="vl-modal-pill-btn" onClick={() => void loadReceipts()}>
              {t("lt.common.retry")}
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
                  ? t("lt.deliveries.loading")
                  : searchQuery.trim() || filter !== "all"
                    ? t("lt.deliveries.emptyFiltered")
                    : t("lt.deliveries.empty")}
              </h3>
              <p>{t("lt.deliveries.emptyDesc")}</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="lc-scroll">
          <div className="lc-wrap lc" role="list" aria-label={t("lt.deliveries.listAria")}>
            {visibleRecords.map((r) => {
              const { doc, pluginChannel, title } = describeReceipt(r);
              const revocable = canRevoke(r.status);
              const verifiable = canVerify(r.status);
              const waiting = pendingTickets.includes(r.ticket);
              const statusLabel = t(DELIVERY_STATUS_KEYS[r.status]);
              const [condBefore, condAfter] = r.pendingSubject
                ? t("lt.deliveries.triggerCondition", { subject: "\u0000" }).split("\u0000")
                : ["", ""];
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
                        {t("lt.deliveries.updatedAt", {
                          revision: r.item.revision,
                          time: time(r.updatedAt),
                        })}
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
                        {t("lt.deliveries.window", { start: time(r.notBefore), end: time(r.expiresAt) })}
                      </small>
                    )}
                    {r.pendingSubject && (
                      <small>
                        {condBefore}
                        <bdi>{r.pendingSubject}</bdi>
                        {condAfter}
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
                        {t("lt.deliveries.viewMatter")}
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
                            ? t("lt.deliveries.revoking")
                            : t("lt.deliveries.verifying")
                          : revocable
                            ? r.status === "attempting"
                              ? t("lt.deliveries.tryRevoke")
                              : t("lt.deliveries.revoke")
                            : pluginChannel
                              ? t("lt.deliveries.verifyPlugin")
                              : r.kind === "draft"
                                ? t("lt.deliveries.verifyMail")
                                : t("lt.deliveries.verifyFile")}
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
