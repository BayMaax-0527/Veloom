import {
  DEFAULT_LOOMI_APPEARANCE,
  LOOMI_ICON_STYLES,
  LOOMI_MOUTH_STYLES,
  LOOMI_PALETTE_IDS,
  LOOMI_SPECIES_IDS,
  normalizeLoomiAppearance,
  type LoomiAvatarState,
  type LoomiAppearancePatch,
} from "@veloom/shared";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoomiAppearancePicker } from "./LoomiAppearancePicker.js";
import { LoomiAvatar } from "./LoomiAvatar.js";
import { LOOMI_SPECIES_CATALOG } from "./LoomiCatalog.js";
import { LoomiNavIcon } from "./LoomiNavIcon.js";
import { UnifiedSidebar } from "./UnifiedSidebar.js";

function AppearanceHost({ onChange }: { onChange(patch: LoomiAppearancePatch): void }) {
  const [value, update] = useState(DEFAULT_LOOMI_APPEARANCE);
  return (
    <LoomiAppearancePicker
      value={value}
      onChange={(patch) => {
        onChange(patch);
        update((prev) => normalizeLoomiAppearance(patch, prev));
      }}
    />
  );
}

describe("LoomiAvatar, LoomiNavIcon & LoomiAppearancePicker", () => {
  afterEach(() => {
    cleanup();
  });

  it("normalizes partial and invalid appearance payloads safely", () => {
    expect(normalizeLoomiAppearance(undefined)).toEqual(DEFAULT_LOOMI_APPEARANCE);
    expect(
      normalizeLoomiAppearance({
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
    const states: LoomiAvatarState[] = ["idle", "thinking", "alert"];
    for (const species of LOOMI_SPECIES_IDS) {
      const { container, unmount } = render(
        <div>
          {LOOMI_PALETTE_IDS.map((palette, idx) => (
            <LoomiAvatar
              key={`${species}-${palette}`}
              species={species}
              palette={palette}
              mouth={LOOMI_MOUTH_STYLES[idx % LOOMI_MOUTH_STYLES.length]}
              state={states[idx % states.length]}
              label={`${species}-${palette}`}
            />
          ))}
        </div>
      );
      const gradients = Array.from(container.querySelectorAll("linearGradient")).map((el) => el.id);
      expect(gradients.length).toBe(LOOMI_PALETTE_IDS.length);
      expect(new Set(gradients).size).toBe(LOOMI_PALETTE_IDS.length);
      expect(container.querySelectorAll("[data-loomi-species]").length).toBe(LOOMI_PALETTE_IDS.length);
      unmount();
    }
  });

  it("renders monochrome 16px LoomiNavIcon for every species and icon style", () => {
    for (const species of LOOMI_SPECIES_IDS) {
      for (const iconStyle of LOOMI_ICON_STYLES) {
        const { container, unmount } = render(<LoomiNavIcon species={species} iconStyle={iconStyle} />);
        const svg = container.querySelector("svg");
        expect(svg).not.toBeNull();
        expect(svg?.getAttribute("data-loomi-species")).toBe(species);
        expect(svg?.getAttribute("data-loomi-icon-style")).toBe(iconStyle);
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
    expect(LOOMI_SPECIES_CATALOG).toHaveLength(8);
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
      expect(preview.querySelector("svg")?.getAttribute("data-loomi-species")).toBe("puff");
      fireEvent.click(preview);
      expect(onChange).toHaveBeenLastCalledWith({ iconStyle: style });
      expect(preview.querySelector("svg")?.getAttribute("data-loomi-icon-style")).toBe(style);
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
      <LoomiAppearancePicker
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

  it("updates UnifiedSidebar left nav icon immediately when loomiAppearance changes", () => {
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
        loomiAppearance={{ species: "miu", palette: "sky", mouth: "smile", iconStyle: "eyes" }}
      />
    );
    const loomiBtn = screen.getByRole("button", { name: "Loomi" });
    expect(loomiBtn.querySelector("svg")?.getAttribute("data-loomi-species")).toBe("miu");
    expect(loomiBtn.querySelector("svg")?.getAttribute("data-loomi-icon-style")).toBe("eyes");

    rerender(
      <UnifiedSidebar
        {...baseProps}
        loomiAppearance={{
          species: "nori",
          palette: "mint",
          mouth: "cat",
          iconStyle: "clean",
          name: "BayMax",
        }}
      />
    );
    const renamedBtn = screen.getByRole("button", { name: "BayMax" });
    expect(container.querySelector('svg[data-loomi-species="nori"]')).not.toBeNull();
    expect(renamedBtn.querySelector("svg")?.getAttribute("data-loomi-icon-style")).toBe("clean");
    expect(renamedBtn.getAttribute("title")).toContain("BayMax");
  });

  it("releases mouse focus on UnifiedSidebar session row click while preserving keyboard focus", () => {
    const noop = () => {};
    const noopAsync = async () => {};
    const onSelectSession = vi.fn();
    const project = {
      id: "p1",
      name: "Veloom",
      path: "/tmp/veloom",
      createdAt: "2026-12-20T00:00:00Z",
      lastOpenedAt: "2026-12-20T00:00:00Z",
    };
    const session = {
      id: "s1",
      projectId: "p1",
      title: "测试对话标题",
      providerId: "opencode" as const,
      modelId: null,
      thoughtLevel: null,
      acpSessionId: null,
      groupId: null,
      pinned: false,
      archived: false,
      sortOrder: 0,
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    render(
      <UnifiedSidebar
        navTab="chat"
        pendingTodoCount={0}
        loomRunningCycle={false}
        theme="light"
        settingsOpen={false}
        projects={[project]}
        activeProject={project}
        sessions={[session]}
        activeSessionId="s1"
        streamingSessionId={null}
        organization={{ grouped: false, order: "manual", archive: "hide", groups: [] }}
        searchQuery=""
        onSelectNavTab={noop}
        onSearchQueryChange={noop}
        onSelectProject={noop}
        onPickProject={noop}
        onRemoveProject={noop}
        onNewSession={noop}
        onSelectSession={onSelectSession}
        onRenameSession={noopAsync}
        onTogglePin={noopAsync}
        onToggleArchive={noopAsync}
        onMoveToGroup={noopAsync}
        onDeleteSession={noopAsync}
        onReorderSession={noopAsync}
        onUpdateOrganization={noopAsync}
        onCreateGroup={noopAsync}
        onRenameGroup={noopAsync}
        onRemoveGroup={noopAsync}
        onToggleTheme={noop}
        onOpenUsage={noop}
        onOpenSettings={noop}
      />
    );

    const rowBtn = screen.getByRole("button", { name: "测试对话标题" });
    rowBtn.focus();
    expect(document.activeElement).toBe(rowBtn);

    // Mouse click (detail > 0) selects and blurs so hover-only actions hide once cursor leaves
    fireEvent.click(rowBtn, { detail: 1 });
    expect(onSelectSession).toHaveBeenCalledWith("s1");
    expect(document.activeElement).not.toBe(rowBtn);

    // Keyboard activation (detail === 0) preserves focus for accessibility
    rowBtn.focus();
    fireEvent.click(rowBtn, { detail: 0 });
    expect(document.activeElement).toBe(rowBtn);
  });

  it("supports inline pill renaming via Enter, blur, unmount flush, Escape cancel, and empty reset", () => {
    const onChange = vi.fn();
    const { unmount } = render(<AppearanceHost onChange={onChange} />);

    // Default displays Loomi inside editable pill
    const pill = screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" });
    expect(pill.textContent).toBe("Loomi");
    expect(pill.querySelector("svg")).not.toBeNull();

    // Click pill -> edit -> Enter commits
    fireEvent.click(pill);
    const input = screen.getByRole("textbox", { name: "修改伙伴名称" }) as HTMLInputElement;
    expect(input.value).toBe("Loomi");
    fireEvent.change(input, { target: { value: "  BayMax  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ name: "BayMax" });
    expect(screen.getByRole("button", { name: "修改伙伴名称，当前为 BayMax" }).textContent).toBe("BayMax");

    // Click pill -> type -> Escape cancels without saving or bubbling
    fireEvent.click(screen.getByRole("button", { name: "修改伙伴名称，当前为 BayMax" }));
    const cancelInput = screen.getByRole("textbox", { name: "修改伙伴名称" });
    fireEvent.change(cancelInput, { target: { value: "临时取消" } });
    const docEscape = vi.fn();
    document.addEventListener("keydown", docEscape);
    fireEvent.keyDown(cancelInput, { key: "Escape" });
    document.removeEventListener("keydown", docEscape);
    expect(docEscape).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "修改伙伴名称，当前为 BayMax" })).toBeTruthy();

    // Click pill -> clear -> blur resets to default Loomi
    fireEvent.click(screen.getByRole("button", { name: "修改伙伴名称，当前为 BayMax" }));
    const resetInput = screen.getByRole("textbox", { name: "修改伙伴名称" });
    fireEvent.change(resetInput, { target: { value: "   " } });
    fireEvent.blur(resetInput);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith({ name: "" });
    expect(screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" })).toBeTruthy();

    // Click pill -> type -> unmount before blur (popover outside pointerdown) still commits
    fireEvent.click(screen.getByRole("button", { name: "修改伙伴名称，当前为 Loomi" }));
    fireEvent.change(screen.getByRole("textbox", { name: "修改伙伴名称" }), { target: { value: "小云" } });
    unmount();
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith({ name: "小云" });
  });
});
