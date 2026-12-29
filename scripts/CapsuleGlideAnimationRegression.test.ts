import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  CAPSULE_GLIDE_SELECTOR,
  resolveCapsuleGlideTransition,
} from "../packages/ui/src/components/GlobalCapsuleGlide.js";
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
    "packages/ui/src/components/CodeFileEditorToolbar.tsx",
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

test("GlobalCapsuleGlide state machine snaps initially, glides on active switch, preserves in-flight animation, and hides on empty selection", () => {
  const btnA = { id: "a" } as unknown as HTMLElement;
  const btnB = { id: "b" } as unknown as HTMLElement;

  // Initial mount snaps without animation
  const initial = resolveCapsuleGlideTransition(undefined, btnA, { x: 4, y: 4, w: 60, h: 26 }, true);
  assert.equal(initial.mode, "ready");
  assert.equal(initial.next.measured, true);
  assert.equal(initial.next.animating, false);

  // Switching to a different active button glides smoothly
  const switched = resolveCapsuleGlideTransition(initial.next, btnB, { x: 66, y: 4, w: 80, h: 26 }, true);
  assert.equal(switched.mode, "animate");
  assert.equal(switched.next.animating, true);

  // Identical geometry from ResizeObserver mid-transition returns noop and keeps animating=true
  const sameGeom = resolveCapsuleGlideTransition(switched.next, btnB, { x: 66, y: 4, w: 80, h: 26 }, false);
  assert.equal(sameGeom.mode, "noop");
  assert.equal(sameGeom.next.animating, true);

  // Geometry change on same button (e.g. font scale / window resize) snaps cleanly
  const resized = resolveCapsuleGlideTransition(switched.next, btnB, { x: 72, y: 4, w: 88, h: 26 }, false);
  assert.equal(resized.mode, "ready");
  assert.equal(resized.next.w, 88);

  // Empty selection hides thumb cleanly and next selection snaps rather than flying from 0
  const hidden = resolveCapsuleGlideTransition(resized.next, null, null, true);
  assert.equal(hidden.mode, "hidden");
  assert.equal(hidden.next.w, 0);
  const reselected = resolveCapsuleGlideTransition(hidden.next, btnA, { x: 4, y: 4, w: 60, h: 26 }, true);
  assert.equal(reselected.mode, "ready");
});

test("Unified segmented capsule glide infrastructure is wired globally across Main, Theme, Tabs primitive, Settings, and Onboarding", async () => {
  assert.ok(CAPSULE_GLIDE_SELECTOR.includes(".vl-segmented"));
  assert.ok(CAPSULE_GLIDE_SELECTOR.includes(".vl-onboarding-steps"));
  assert.ok(CAPSULE_GLIDE_SELECTOR.includes(".vl-onboarding-segmented"));
  assert.ok(CAPSULE_GLIDE_SELECTOR.includes(".vl-loom-cfg-tabs"));
  assert.ok(CAPSULE_GLIDE_SELECTOR.includes(".vl-capsule-glide"));

  const [mainSrc, themeSrc, tabsSrc, glideCss] = await Promise.all([
    readFile("packages/ui/src/Main.tsx", "utf8"),
    readFile("packages/ui/src/styles/Theme.css", "utf8"),
    readFile("packages/ui/src/primitives/Tabs.tsx", "utf8"),
    readFile("packages/ui/src/styles/theme/ThemeCapsuleGlide.css", "utf8"),
  ]);

  assert.match(mainSrc, /<GlobalCapsuleGlide\s*\/>/);
  assert.match(themeSrc, /ThemeCapsuleGlide\.css/);
  assert.match(tabsSrc, /data-vl-capsule-glide="true"/);
  assert.match(glideCss, /@layer\s+overrides/);
  assert.match(glideCss, /prefers-reduced-motion:\s*reduce/);
});
