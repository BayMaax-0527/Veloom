import assert from "node:assert/strict";
import test from "node:test";
import { workspaceColumns } from "../packages/ui/src/WorkspaceLayout.js";

test("right workbench scales with the window and preserves the conversation minimum", () => {
  const wide = workspaceColumns(1440, false, 240, null, true);
  const narrow = workspaceColumns(1000, false, 240, null, true);
  assert.equal(wide.right, 576);
  assert.equal(narrow.canDock, true);
  assert.equal(1000 - 1 - narrow.left - narrow.right, 420);
});

test("stored divider preferences return when space permits", () => {
  const medium = workspaceColumns(1000, false, 320, 480, true);
  assert.equal(medium.left, 320);
  assert.equal(medium.right, 259);
  const tight = workspaceColumns(940, false, 320, 480, true);
  assert.equal(tight.right, 240);
  assert.equal(tight.left, 279);
  const wide = workspaceColumns(1440, false, 320, 480, true);
  assert.equal(wide.left, 320);
  assert.equal(wide.right, 480);
});

test("the panel can float when there is too little room and dock once the sidebar collapses", () => {
  assert.equal(workspaceColumns(800, false, 240, null, true).canDock, false);
  const folded = workspaceColumns(800, true, 240, null, true);
  assert.equal(folded.canDock, true);
  assert.equal(folded.left, 0);
  assert.equal(folded.right, 320);
  assert.ok(800 - 1 - folded.right >= 420);
});
