import type { LiteTableView } from "@veloom/shared/LoomLite";
import { useState } from "react";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../primitives/Dialog.js";
import { Input } from "../primitives/Input.js";
import styles from "./LoomiRichPreviews.module.css";
import common from "./ProactiveAgentView.module.css";

export type EditableTable = { cardId: string; table: LiteTableView; revision: number };

export function LoomiTableEditor({
  edit,
  agent,
  close,
}: {
  edit: EditableTable;
  agent: AgentController;
  close: () => void;
}) {
  const { t } = useT();
  const { table, cardId, revision } = edit;
  const [rows, setRows] = useState(table.rows);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [error, setError] = useState("");
  const needle = query.trim().toLowerCase();
  // Filter and page the immutable source rows. Editing a value never changes its target or position.
  const filtered = table.rows.flatMap((row, index) =>
    !needle ||
    table.columns.some((c) =>
      String(row[c.key] ?? "")
        .toLowerCase()
        .includes(needle)
    )
      ? [index]
      : []
  );
  const pageSize = 20;
  const visible = filtered.slice(page * pageSize, (page + 1) * pageSize);
  const dirty = rows.some((row, index) =>
    table.columns.some((col) => String(row[col.key] ?? "") !== String(table.rows[index]?.[col.key] ?? ""))
  );
  async function save() {
    if (agent.pending || !dirty) return;
    const next = rows.slice();
    for (const [index, row] of rows.entries()) {
      const source = table.rows[index];
      if (source === row) continue;
      const changed = { ...row };
      for (const col of table.columns) {
        const value = row[col.key];
        if (typeof source[col.key] !== "number" || typeof value !== "string") continue;
        if (!value.trim() || !Number.isFinite(Number(value)))
          return setError(t("lc.tbl.numericError", { row: index + 1, col: col.label }));
        changed[col.key] = Number(value);
      }
      next[index] = changed;
    }
    setError("");
    if (
      await agent.run({ op: "edit", cardId, productId: table.id, revision, bodyText: JSON.stringify(next) })
    )
      close();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !dirty && !agent.pending) close();
      }}
    >
      <DialogContent size="lg">
        <DialogHeader showClose={!dirty && !agent.pending}>
          <DialogTitle>{t("lc.tbl.editTitle")}</DialogTitle>
          <DialogDescription>{t("lc.tbl.editDesc", { title: table.title, revision })}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Input
            aria-label={t("lc.tbl.searchPlaceholder")}
            placeholder={t("lc.tbl.searchPlaceholder")}
            value={query}
            onChange={(e) => {
              setPage(0);
              setQuery(e.target.value);
            }}
          />
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>{t("lc.tbl.origRowCol")}</th>
                  {table.columns.map((col) => (
                    <th key={col.key}>{col.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map((index) => (
                  <tr key={index}>
                    <th scope="row">{index + 1}</th>
                    {table.columns.map((col) => (
                      <td key={col.key}>
                        <Input
                          size="sm"
                          containerClassName={styles.cellEditor}
                          aria-label={t("lc.tbl.cellAria", { row: index + 1, col: col.label })}
                          value={rows[index][col.key] ?? ""}
                          disabled={!!agent.pending}
                          onChange={(e) => {
                            const value = e.target.value;
                            setError("");
                            setRows((prev) => {
                              const next = prev.slice();
                              next[index] = { ...next[index], [col.key]: value };
                              return next;
                            });
                          }}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {filtered.length > pageSize && (
            <div className={styles.footLeft}>
              <Button disabled={!page} size="sm" onClick={() => setPage(page - 1)}>
                {t("lc.tbl.prevPage")}
              </Button>
              <span>
                {page + 1} / {Math.ceil(filtered.length / pageSize)}
              </span>
              <Button
                size="sm"
                disabled={(page + 1) * pageSize >= filtered.length}
                onClick={() => setPage(page + 1)}
              >
                {t("lc.tbl.nextPage")}
              </Button>
            </div>
          )}
          {(error || agent.error) && (
            <div className={common.warning} role="alert">
              {error || agent.error}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button disabled={!!agent.pending} onClick={close}>
            {t("common.cancel")}
          </Button>
          <Button disabled={!!agent.pending || !dirty} variant="primary" onClick={() => void save()}>
            {t("lc.tbl.saveTable")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
