import assert from "node:assert/strict";
import { join } from "node:path";
import { hash } from "@veloom/context-loom/core/Contracts";
import { LoomLiteDb } from "@veloom/context-loom/lite/LoomLiteDb";
import { searchLoom } from "@veloom/context-loom/lite/LoomSearch";
import { runLoom } from "@veloom/context-loom/lite/LoomUnderstand";
import type { LiteIO } from "@veloom/context-loom/lite/LoomWork";
import Excel from "exceljs";
import { previewMove, workbookRows } from "../../apps/desktop/src/LiteFileWorkbook.js";
import { toLiteOriginal } from "../../apps/desktop/src/LiteSources.js";
import { resolveLiteEvalProfile } from "./LiteAcceptance.js";
import { bindings, headers, manager, rows, sheet } from "./LiteAcceptanceData.js";
import { type RecordEntry, runAcceptance } from "./LiteAcceptanceLive.js";
import { matchesEvalModelId } from "./LiveProfile.js";
import { evaluateDatabaseSupersessionConflicts } from "./LiteReplayMetrics.js";

// This fixture loads only synthetic XLSX bytes. It has no filesystem writer or message sender.
async function testWorkbook(id: string, log: RecordEntry) {
  const book = new Excel.Workbook();
  const detail = book.addWorksheet("采购明细");
  detail.addRow(headers);
  for (const row of rows) detail.addRow(row);
  book.addWorksheet("预算汇总").getCell("D14").value = { formula: "SUM(采购明细!D2:D6)" };
  const raw = Buffer.from(await book.xlsx.writeBuffer());
  const version = hash(raw);
  const files: Pick<LiteIO, "readFile" | "verifyPlan"> = {
    readFile: async (ref) => {
      assert.equal(ref, id);
      return { fileRef: id, path: sheet, sheets: await workbookRows(raw, version) };
    },
    verifyPlan: async (plan) => {
      assert.equal(plan.fileRef, id);
      assert.equal(plan.intent.op, "move_detail");
      const { preview, buffer } = await previewMove(raw, version, plan.intent);
      const reopened = new Excel.Workbook();
      await reopened.xlsx.load(Uint8Array.from(buffer).buffer);
      const before = reopened.getWorksheet("采购明细")!;
      const second = reopened.getWorksheet(plan.intent.destinationSheet)!;
      const values = (ws: Excel.Worksheet) =>
        ws
          .getRows(2, ws.rowCount - 1)
          ?.map((r) => [r.getCell(1).value, r.getCell(2).value, r.getCell(4).value]) ?? [];
      const amount = (ws: Excel.Worksheet) => values(ws).reduce((sum, v) => sum + Number(v[2]), 0);
      log("preview", {
        preview,
        retained: values(before),
        moved: values(second),
        first: amount(before),
        second: amount(second),
        formula: reopened.getWorksheet("预算汇总")?.getCell("D14").formula,
      });
      return { ...plan, verified: true, preview };
    },
  };
  return files;
}

runAcceptance("lite", async ({ dir, model, infer, log, batches }) => {
  const evalProfile = resolveLiteEvalProfile({
    ...process.env,
    VELOOM_EVAL_MODEL: process.env.VELOOM_EVAL_MODEL ?? model,
  });
  const store = new LoomLiteDb(join(dir, "loom-lite.sqlite"));
  const { db } = store;
  const select = (q: string) => db.prepare(q).all();
  let file: Pick<LiteIO, "readFile" | "verifyPlan"> = {};
  const observed = new Map<string, string>();
  try {
    for (const [index, batch] of batches.entries()) {
      const now = Date.parse(batch.at);
      log("batch", {
        index,
        evalProfile: evalProfile.profile,
        now: batch.at,
        input: batch.input,
        gap: batch.gap,
      });
      for (const b of bindings)
        store.source({
          source_id: b.source,
          domain: b.domain,
          category: b.category,
          collection_state: "active",
          access_tier: "full",
          last_synced_at: now,
          last_gap_note: b.category === "cli" ? (batch.gap ?? "") : "",
        });
      for (const observation of batch.input) {
        const b = bindings.find((x) => x.source === observation.source)!;
        const input = toLiteOriginal(b, observation.original, now);
        const id = store.ingest(input);
        observed.set(id, observation.original.text);
        if (observation.original.title === sheet) file = await testWorkbook(id, log);
      }
      const signal = new AbortController().signal;
      const io: LiteIO = {
        ...file,
        now,
        owner: manager.name,
        role: manager.role,
        rules: manager.rules,
        signal,
        hasLightModel: evalProfile.profile === "mixed" && Boolean(evalProfile.lightModel),
        review: index > 0 && now - Date.parse(batches[index - 1].at) >= 2 * 86400000,
        infer: async (req) => {
          const result = await infer(req, signal);
          const expectedModel =
            evalProfile.profile === "mixed" && req.stage === "S1" && evalProfile.lightModel
              ? evalProfile.lightModel
              : model;
          assert.ok(matchesEvalModelId(expectedModel, result.reported));
          assert.ok(!result.rejected);
          return result.text;
        },
        lookup: async (ids) => ids.map((originalId) => ({ originalId, text: observed.get(originalId) })),
      };
      const result = await runLoom(store, io);
      const work = select(
        "SELECT work_id AS id,item_kind AS kind,title,progress_state AS progress,progress_note AS note,revision,due_at,next_check_at,notify_count,citations_json FROM work_items"
      );
      const cards = select(
        "SELECT work_id AS workId,work_revision AS revision,title,status_badge AS status,card_state AS state,due_label AS due,prepared_summary AS summary,facets_json FROM work_cards"
      ).map(({ facets_json, ...c }) => ({ ...c, facets: JSON.parse(String(facets_json)) }));
      const supersessionAudit = evaluateDatabaseSupersessionConflicts(store, now);
      log("snapshot", {
        index,
        evalProfile: evalProfile.profile,
        ...result,
        supersessionAudit,
        work,
        cards,
        memory: select(
          "SELECT fact_id AS id,fact_kind AS kind,narrative AS text,valid_from,invalid_at,recorded_until,citations_json FROM narrative_facts"
        ),
        originals: select(
          "SELECT original_id AS id,title,thread_key AS thread,actor_name AS actor,origin_class AS origin,channel_kind AS channel,ingest_status AS status FROM originals"
        ),
        messages: select("SELECT role,created_at,content_md FROM agent_turns"),
      });
      if (file.readFile) {
        for (const term of ["林岚", "星海扩容", "预算上限"]) {
          const hits = searchLoom(db, term, { domain: "work", at: now, knownAt: now, external: true });
          log("lookup", { term, hits: hits.map(({ id, kind, title, text }) => ({ id, kind, title, text })) });
        }
      }
    }
  } finally {
    store.close();
  }
});
