import {
  DEFAULT_VELO_APPEARANCE,
  VELO_ICON_STYLES,
  VELO_MOUTH_STYLES,
  VELO_PALETTE_IDS,
  VELO_SPECIES_IDS,
  normalizeVeloAppearance,
  type VeloAvatarState,
  type VeloAppearancePatch,
} from "@veloom/shared";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { VELO_SPECIES_CATALOG } from "./VeloCatalog.js";
import { VeloNavIcon } from "./VeloNavIcon.js";
import { UnifiedSidebar } from "./UnifiedSidebar.js";

function AppearanceHost({ onChange }: { onChange(patch: VeloAppearancePatch): void }) {
  const [value, update] = useState(DEFAULT_VELO_APPEARANCE);
  return (
    <VeloAppearancePicker
      value={value}
      onChange={(patch) => {
        onChange(patch);
        update({ ...value, ...patch });
      }}
    />
  );
}

describe("VeloAvatar, VeloNavIcon & VeloAppearancePicker", () => {
  afterEach(() => {
    cleanup();
  });

  it("normalizes partial and invalid appearance payloads safely", () => {
    expect(normalizeVeloAppearance(undefined)).toEqual(DEFAULT_VELO_APPEARANCE);
    expect(
      normalizeVeloAppearance({
        species: "invalid" as never,
        palette: "mint",
        mouth: "cat",
        iconStyle: "bogus" as never,
      })
    ).toEqual({
      species: "miu",
      palette: "mint",
      mouth: "cat",
      iconStyle: "eyes",
    });
  });

  it("renders all 8 species across palettes, mouth styles, and living states with unique gradient ids", () => {
    const states: VeloAvatarState[] = ["idle", "thinking", "alert"];
    for (const species of VELO_SPECIES_IDS) {
      const { container, unmount } = render(
        <div>
          {VELO_PALETTE_IDS.map((palette, idx) => (
            <VeloAvatar
              key={`${species}-${palette}`}
              species={species}
              palette={palette}
              mouth={VELO_MOUTH_STYLES[idx % VELO_MOUTH_STYLES.length]}
              state={states[idx % states.length]}
              label={`${species}-${palette}`}
            />
          ))}
        </div>
      );
      const gradients = Array.from(container.querySelectorAll("linearGradient")).map((el) => el.id);
      expect(gradients.length).toBe(VELO_PALETTE_IDS.length);
      expect(new Set(gradients).size).toBe(VELO_PALETTE_IDS.length);
      expect(container.querySelectorAll("[data-velo-species]").length).toBe(VELO_PALETTE_IDS.length);
      unmount();
    }
  });

  it("renders monochrome 16px VeloNavIcon for every species and icon style", () => {
    for (const species of VELO_SPECIES_IDS) {
      for (const iconStyle of VELO_ICON_STYLES) {
        const { container, unmount } = render(<VeloNavIcon species={species} iconStyle={iconStyle} />);
        const svg = container.querySelector("svg");
        expect(svg).not.toBeNull();
        expect(svg?.getAttribute("data-velo-species")).toBe(species);
        expect(svg?.getAttribute("data-velo-icon-style")).toBe(iconStyle);
        expect(svg?.getAttribute("stroke")).toBe("currentColor");
        expect(svg?.getAttribute("width")).toBe("16");
        const side = Number(svg?.getAttribute("viewBox")?.split(" ")[2]);
        expect(side).toBeLessThan(24);
        expect((Number(svg?.getAttribute("stroke-width")) * 24) / side).toBeCloseTo(1.75);
        unmount();
      }
    }
  });

  it("keeps all appearance controls in one picker and cycles the live sidebar preview", () => {
    const onChange = vi.fn();
    render(<AppearanceHost onChange={onChange} />);
    expect(VELO_SPECIES_CATALOG).toHaveLength(8);
    expect(screen.getAllByRole("radio")).toHaveLength(8 + 4 + 3);
    expect(screen.getByRole("radio", { name: "云猫", checked: true })).toBeTruthy();
    expect(screen.queryByText("思考活跃")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "垂耳兔" }));
    expect(onChange).toHaveBeenLastCalledWith({ species: "puff" });
    fireEvent.click(screen.getByRole("radio", { name: "薄荷露" }));
    expect(onChange).toHaveBeenLastCalledWith({ palette: "mint" });
    fireEvent.click(screen.getByRole("radio", { name: "精致小嘴" }));
    expect(onChange).toHaveBeenLastCalledWith({ mouth: "cat" });
    for (const [label, style] of [
      ["极简双眸", "smile"],
      ["浅弧微弯", "clean"],
      ["纯净剪影", "eyes"],
    ]) {
      const preview = screen.getByRole("button", { name: "切换侧栏图标，当前为" + label });
      expect(preview.querySelector("svg")?.getAttribute("data-velo-species")).toBe("puff");
      fireEvent.click(preview);
      expect(onChange).toHaveBeenLastCalledWith({ iconStyle: style });
      expect(preview.querySelector("svg")?.getAttribute("data-velo-icon-style")).toBe(style);
    }
    expect(onChange).toHaveBeenCalledTimes(6);
  });

  it("draws a complete colour disc with space for one inset selection ring", () => {
    render(<AppearanceHost onChange={vi.fn()} />);
    const group = screen.getByRole("radiogroup", { name: "选择 Loomi 色系" });
    const ids = new Set<string>();
    for (const button of group.querySelectorAll("button")) {
      fireEvent.click(button);
      const svg = button.querySelector("svg")!;
      const [disk, ring] = svg.querySelectorAll("circle");
      const gradient = svg.querySelector("linearGradient")!.id;
      ids.add(gradient);
      expect(disk.getAttribute("fill")).toBe("url(#" + gradient + ")");
      expect(group.querySelectorAll("circle[stroke]")).toHaveLength(1);
      const radius = Number(ring.getAttribute("r")),
        half = Number(ring.getAttribute("stroke-width")) / 2;
      expect(radius - half).toBeGreaterThan(Number(disk.getAttribute("r")));
      expect(radius + half).toBeLessThan(Number(svg.getAttribute("width")) / 2);
    }
    expect(ids.size).toBe(4);
  });

  it("shows the current mouth name before the controls and updates it for clicks and arrow keys", () => {
    const onChange = vi.fn();
    render(<AppearanceHost onChange={onChange} />);
    const group = screen.getByRole("radiogroup", { name: "头像嘴型" });
    expect(group.previousElementSibling?.textContent).toBe("轻盈浅笑");
    fireEvent.click(screen.getByRole("radio", { name: "精致小嘴" }));
    expect(group.previousElementSibling?.textContent).toBe("精致小嘴");
    fireEvent.keyDown(screen.getByRole("radio", { name: "精致小嘴" }), { key: "ArrowRight" });
    expect(group.previousElementSibling?.textContent).toBe("极简无嘴");
    expect(screen.getByRole("radio", { name: "极简无嘴", checked: true })).toBeTruthy();
  });

  it("supports arrow keys within each group while preserving compact species and palette selection", () => {
    const onChange = vi.fn();
    render(
      <VeloAppearancePicker
        value={{ species: "nori", palette: "iris", mouth: "smile", iconStyle: "eyes" }}
        onChange={onChange}
      />
    );
    fireEvent.keyDown(screen.getByRole("radio", { name: "露珠鲸" }), { key: "ArrowUp" });
    expect(onChange).toHaveBeenLastCalledWith({ species: "miu" });
    fireEvent.keyDown(screen.getByRole("radio", { name: "轻盈浅笑" }), { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith({ mouth: "none" });
    fireEvent.click(screen.getByRole("radio", { name: "云尾狐" }));
    expect(onChange).toHaveBeenLastCalledWith({ species: "foxy" });
    fireEvent.click(screen.getByRole("radio", { name: "暖云桃" }));
    expect(onChange).toHaveBeenLastCalledWith({ palette: "peach" });
  });

  it("updates UnifiedSidebar left nav icon immediately when veloAppearance changes", () => {
    const noop = () => {};
    const noopAsync = async () => {};
    const baseProps = {
      navTab: "chat" as const,
      pendingTodoCount: 0,
      loomRunningCycle: false,
      theme: "light" as const,
      settingsOpen: false,
      projects: [],
      activeProject: null,
      sessions: [],
      activeSessionId: null,
      streamingSessionId: null,
      organization: { grouped: false, order: "manual" as const, archive: "hide" as const, groups: [] },
      searchQuery: "",
      onSelectNavTab: noop,
      onSearchQueryChange: noop,
      onSelectProject: noop,
      onPickProject: noop,
      onRemoveProject: noop,
      onNewSession: noop,
      onSelectSession: noop,
      onRenameSession: noopAsync,
      onTogglePin: noopAsync,
      onToggleArchive: noopAsync,
      onMoveToGroup: noopAsync,
      onDeleteSession: noopAsync,
      onReorderSession: noopAsync,
      onUpdateOrganization: noopAsync,
      onCreateGroup: noopAsync,
      onRenameGroup: noopAsync,
      onRemoveGroup: noopAsync,
      onToggleTheme: noop,
      onOpenUsage: noop,
      onOpenSettings: noop,
    };

    const { container, rerender } = render(
      <UnifiedSidebar
        {...baseProps}
        veloAppearance={{ species: "miu", palette: "sky", mouth: "smile", iconStyle: "eyes" }}
      />
    );
    const veloBtn = screen.getByRole("button", { name: "Loomi" });
    expect(veloBtn.querySelector("svg")?.getAttribute("data-velo-species")).toBe("miu");
    expect(veloBtn.querySelector("svg")?.getAttribute("data-velo-icon-style")).toBe("eyes");

    rerender(
      <UnifiedSidebar
        {...baseProps}
        veloAppearance={{ species: "nori", palette: "mint", mouth: "cat", iconStyle: "clean" }}
      />
    );
    expect(container.querySelector('svg[data-velo-species="nori"]')).not.toBeNull();
    expect(veloBtn.querySelector("svg")?.getAttribute("data-velo-icon-style")).toBe("clean");
  });
});
