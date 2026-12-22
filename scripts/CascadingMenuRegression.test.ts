import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { computeFlyoutPosition } from "../packages/ui/src/components/CascadingSubmenu.js";
import { computeNextQuickBarExpanded } from "../packages/ui/src/components/ComposerHelpers.js";
import { EnginePicker } from "../packages/ui/src/components/EnginePicker.js";

test("computeFlyoutPosition opens right when space permits and aligns vertically to hovered row", () => {
  const pos = computeFlyoutPosition({
    anchorRect: { top: 300, bottom: 330, left: 400, right: 644 },
    parentRect: { top: 260, bottom: 420, left: 400, right: 644 },
    flyoutWidth: 230,
    flyoutHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(pos.side, "right");
  assert.equal(pos.left, 650);
  assert.equal(pos.top, 296);
});

test("computeFlyoutPosition flips left near right viewport edge (Quick Bar / Mini Window / Editor More)", () => {
  const pos = computeFlyoutPosition({
    anchorRect: { top: 520, bottom: 550, left: 1000, right: 1244 },
    parentRect: { top: 480, bottom: 640, left: 1000, right: 1244 },
    flyoutWidth: 240,
    flyoutHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(pos.side, "left");
  assert.equal(pos.left, 754);
  assert.equal(pos.top, 516);
});

test("computeFlyoutPosition clamps vertically upward when near bottom edge of viewport", () => {
  const pos = computeFlyoutPosition({
    anchorRect: { top: 710, bottom: 740, left: 420, right: 664 },
    parentRect: { top: 610, bottom: 760, left: 420, right: 664 },
    flyoutWidth: 220,
    flyoutHeight: 240,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(pos.side, "right");
  assert.equal(pos.left, 670);
  assert.equal(pos.top, 800 - 8 - 240);
});

test("computeFlyoutPosition respects preferSide=left and clamps within margins on narrow viewports", () => {
  const pos = computeFlyoutPosition({
    anchorRect: { top: 4, bottom: 34, left: 180, right: 360 },
    parentRect: { top: 4, bottom: 140, left: 180, right: 360 },
    flyoutWidth: 240,
    flyoutHeight: 120,
    viewportWidth: 400,
    viewportHeight: 500,
    preferSide: "left",
  });
  assert.equal(pos.left, 8);
  assert.equal(pos.top, 8);
});

test("All three AI composer surfaces share unified .composer-box border/shadow/hover/focus rules", () => {
  const shellCss = readFileSync(
    resolve("packages/ui/src/styles/theme/ThemeEvercalcShellSettings.css"),
    "utf8"
  );
  const quickCss = readFileSync(resolve("packages/ui/src/styles/theme/ThemeQuickChatLauncher.css"), "utf8");

  // Main shell CSS applies hover & focus-within uniformly to .composer-box (not excluding quick-bar / quick-panel)
  assert.match(shellCss, /\.composer-box:hover\s*\{/);
  assert.match(shellCss, /\.composer-box:not\(\.drag-active\):focus-within\s*\{/);
  assert.doesNotMatch(shellCss, /\.composer-box:not\(\.is-quick-bar\)/);

  // Quick bar & quick panel no longer override border/box-shadow/background away from .composer-box
  assert.doesNotMatch(quickCss, /\.composer-box\.is-quick-panel:focus-within/);
  assert.doesNotMatch(quickCss, /\.composer-box\.is-quick-bar:focus-within/);
  assert.doesNotMatch(quickCss, /\.engine-trigger-btn/);
});

test("EnginePicker compact mode (Quick Bar & Mini Window) shows only brand icon + model name in trigger while preserving full tooltip", () => {
  const baseProps = {
    providers: [
      {
        id: "codex",
        label: "Codex",
        vendor: "OpenAI",
        protocol: "acp-adapter" as const,
        kind: "acp" as const,
        cliInstalled: true,
        cliPath: "/bin/codex",
        cliVersion: "0.9",
        adapterAvailable: true,
        launchCommand: "codex-acp",
        launchArgs: [],
        ready: true,
      },
    ],
    providerId: "codex",
    config: {
      providerId: "codex",
      modelConfigId: "model",
      currentModelId: "6.2-astra",
      models: [{ value: "6.2-astra", name: "6.2 Astra" }],
      thoughtConfigId: "effort",
      currentThoughtLevel: "max",
      thoughtLevels: [{ value: "max", name: "Max" }],
      modeConfigId: "mode",
      currentModeId: "auto",
      modes: [{ value: "auto", name: "Auto review" }],
    },
    selectedModelId: "6.2-astra",
    selectedThoughtLevel: "max",
    selectedModeId: "auto",
    loadingConfig: false,
    onSelectProvider: () => {},
    onSelectModel: () => {},
    onSelectThoughtLevel: () => {},
    onSelectMode: () => {},
  };

  for (const compact of [false, true]) {
    const trigger = (id: string, model: string | null, stale = false) => {
      const props = {
        ...baseProps,
        compact,
        providerId: id,
        selectedModelId: model,
        providers: [{ ...baseProps.providers[0], id, label: id === "opencode" ? "OpenCode" : "Gemini CLI" }],
        config: stale
          ? baseProps.config
          : {
              ...baseProps.config,
              providerId: id,
              currentModelId: model,
              models: model ? [{ value: model, name: model }] : [],
            },
      };
      return renderToStaticMarkup(React.createElement(EnginePicker, props));
    };
    assert.match(trigger("opencode", "opencode/model"), /engine-trigger-text">model</);
    assert.match(trigger("opencode", "foreign/model"), /engine-trigger-text">foreign\/model</);
    assert.match(trigger("gemini", "Gemini 2.5 Pro"), /engine-trigger-text">Gemini 2.5 Pro</);
    assert.doesNotMatch(trigger("gemini", null), /engine-trigger-text/);
    assert.doesNotMatch(trigger("opencode", "6.2-astra", true), /6.2 Astra|Auto review|engine-trigger-text/);
    assert.match(trigger("opencode", "default"), /OpenCode/);
    assert.doesNotMatch(trigger("opencode", "default"), /engine-trigger-text/);
  }

  const fullHtml = renderToStaticMarkup(React.createElement(EnginePicker, baseProps));
  assert.ok(fullHtml.includes("6.2 Astra"));
  assert.ok(fullHtml.includes("Max"));
  assert.ok(fullHtml.includes("Auto review"));

  const compactHtml = renderToStaticMarkup(
    React.createElement(EnginePicker, { ...baseProps, compact: true })
  );
  assert.ok(compactHtml.includes("vl-brand-icon"));
  assert.ok(compactHtml.includes("6.2 Astra"));
  assert.ok(!compactHtml.includes("engine-trigger-effort"));
  assert.ok(compactHtml.includes("Codex · 6.2 Astra · Max · 授权：Auto review"));
});

test("computeNextQuickBarExpanded expands on wrap/newline and uses hysteresis to avoid jitter when backspacing", () => {
  // Empty / short single-line stays compact pill
  assert.equal(computeNextQuickBarExpanded({ currentlyExpanded: false, value: "", scrollHeight: 28 }), false);
  assert.equal(
    computeNextQuickBarExpanded({ currentlyExpanded: false, value: "简短提问", scrollHeight: 28 }),
    false
  );

  // Explicit newline immediately expands
  assert.equal(
    computeNextQuickBarExpanded({ currentlyExpanded: false, value: "第一行\n第二行", scrollHeight: 28 }),
    true
  );

  // Wrapped single-line text exceeding single-line height threshold expands
  assert.equal(
    computeNextQuickBarExpanded({ currentlyExpanded: false, value: "啊".repeat(40), scrollHeight: 52 }),
    true
  );

  // Once expanded, text sitting near the collapsed boundary stays expanded (hysteresis prevents flip-flop!)
  assert.equal(
    computeNextQuickBarExpanded({
      currentlyExpanded: true,
      value: "啊".repeat(26),
      scrollHeight: 24,
      measuredTextWidth: 365,
      collapsedInnerWidth: 380,
    }),
    true
  );

  // Only collapses back once text fits comfortably inside collapsed width - 28px margin
  assert.equal(
    computeNextQuickBarExpanded({
      currentlyExpanded: true,
      value: "简短提问",
      scrollHeight: 24,
      measuredTextWidth: 60,
      collapsedInnerWidth: 380,
    }),
    false
  );

  // Clearing text always collapses immediately
  assert.equal(computeNextQuickBarExpanded({ currentlyExpanded: true, value: "", scrollHeight: 36 }), false);
});
