import type { LiteTableView } from "@veloom/shared/LoomLite";
import { useState } from "react";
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
import common from "./ProactiveAgentView.module.css";
import styles from "./LoomiCards.module.css";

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
          return setError("请核对第 " + (index + 1) + " 行的「" + col.label + "」，原值为数值。");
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
          <DialogTitle>编辑表格</DialogTitle>
          <DialogDescription>
            {table.title} · v{revision} · 修改按原始行序保存
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Input
            aria-label="查找原始行"
            placeholder="查找原始行"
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
                  <th>原行</th>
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
                          aria-label={"第 " + (index + 1) + " 行 " + col.label}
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
                上一页
              </Button>
              <span>
                {page + 1} / {Math.ceil(filtered.length / pageSize)}
              </span>
              <Button
                size="sm"
                disabled={(page + 1) * pageSize >= filtered.length}
                onClick={() => setPage(page + 1)}
              >
                下一页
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
            取消
          </Button>
          <Button disabled={!!agent.pending || !dirty} variant="primary" onClick={() => void save()}>
            保存表格
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
