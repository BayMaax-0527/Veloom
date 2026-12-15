import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  resolveSteadyThumbUpdate,
  shouldStartCrossRemountGlide,
  type ThumbRect,
} from "../packages/ui/src/components/ViewFilterStrip.js";

test("resolveSteadyThumbUpdate preserves in-flight animate flag when ResizeObserver reports identical geometry", () => {
  const animating: ThumbRect = { x: 120, w: 84, visible: true, animate: true };
  // ResizeObserver fires mid-transition with shouldAnimate=false and activeChanged=false
  const afterResize = resolveSteadyThumbUpdate(animating, 120, 84, false, false);
  assert.equal(afterResize, animating);
  assert.equal(afterResize.animate, true);

  // Active tab switch enables gliding animation
  const afterSwitch = resolveSteadyThumbUpdate(
    { x: 0, w: 72, visible: true, animate: false },
    76,
    88,
    true,
    true
  );
  assert.deepEqual(afterSwitch, { x: 76, w: 88, visible: true, animate: true });

  // Pure layout resize with changed coordinates snaps cleanly without transition lag
  const afterWindowResize = resolveSteadyThumbUpdate(animating, 132, 84, false, false);
  assert.deepEqual(afterWindowResize, { x: 132, w: 84, visible: true, animate: false });
});

test("shouldStartCrossRemountGlide activates only when a different active item remounts with valid width", () => {
  assert.equal(
    shouldStartCrossRemountGlide({ x: 0, w: 88, activeId: "marketplace", scrollLeft: 0 }, "skills"),
    true
  );
  assert.equal(
    shouldStartCrossRemountGlide({ x: 0, w: 88, activeId: "skills", scrollLeft: 0 }, "skills"),
    false
  );
  assert.equal(
    shouldStartCrossRemountGlide({ x: 0, w: 0, activeId: "marketplace", scrollLeft: 0 }, "skills"),
    false
  );
  assert.equal(shouldStartCrossRemountGlide(undefined, "skills"), false);
});

test("ViewFilterStrip guards pending cross-remount entry glides against ResizeObserver and uses layout unmount capture", async () => {
  const src = await readFile("packages/ui/src/components/ViewFilterStrip.tsx", "utf8");
  assert.match(src, /if \(!shouldAnimate && pendingEntryRef\.current !== null\) \{\s*return;\s*\}/);
  assert.match(
    src,
    /useLayoutEffect\(\(\) => \{\s*return \(\) => \{[\s\S]*lastThumbByGroup\.set\(storageKey/
  );
  assert.doesNotMatch(src, /\buseEffect\b/);
});

test("All top-bar mode switchers across Office, Code, Changes, and Artifacts use gliding ViewFilterStrip", async () => {
  const files = [
    "packages/ui/src/components/OfficeDocPreview.tsx",
    "packages/ui/src/components/CodeFileEditor.tsx",
    "packages/ui/src/components/RightChangesTab.tsx",
    "packages/ui/src/components/RightWorkbenchArtifacts.tsx",
  ];
  for (const file of files) {
    const src = await readFile(file, "utf8");
    assert.match(src, /<ViewFilterStrip\b/, `${file} should use ViewFilterStrip`);
    assert.doesNotMatch(
      src,
      /className="vl-capsule-tab"/,
      `${file} should not retain static vl-capsule-tab switchers`
    );
  }
});
