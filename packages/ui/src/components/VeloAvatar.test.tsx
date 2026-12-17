import {
  DEFAULT_VELO_APPEARANCE,
  VELO_ICON_STYLES,
  VELO_MOUTH_STYLES,
  VELO_PALETTE_IDS,
  VELO_SPECIES_IDS,
  normalizeVeloAppearance,
  type VeloAvatarState,
} from "@veloom/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { VELO_SPECIES_CATALOG } from "./VeloCatalog.js";
import { VeloNavIcon } from "./VeloNavIcon.js";
import { UnifiedSidebar } from "./UnifiedSidebar.js";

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
        unmount();
      }
    }
  });

  it("emits targeted patches when customizing species, palette, mouth, and 16px icon style", () => {
    const onChange = vi.fn();
    render(<VeloAppearancePicker variant="settings" value={DEFAULT_VELO_APPEARANCE} onChange={onChange} />);

    expect(VELO_SPECIES_CATALOG).toHaveLength(8);
    expect(screen.getByRole("img", { name: "Velo 当前形象：云猫" })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /垂耳兔/ }));
    expect(onChange).toHaveBeenLastCalledWith({ species: "puff" });

    fireEvent.click(screen.getByRole("radio", { name: "薄荷露" }));
    expect(onChange).toHaveBeenLastCalledWith({ palette: "mint" });

    fireEvent.click(screen.getByRole("tab", { name: "精致小嘴" }));
    expect(onChange).toHaveBeenLastCalledWith({ mouth: "cat" });

    fireEvent.click(screen.getByRole("tab", { name: "纯净剪影" }));
    expect(onChange).toHaveBeenLastCalledWith({ iconStyle: "clean" });

    // Local preview state toggle does not trigger persistence patch
    const countBeforeStateToggle = onChange.mock.calls.length;
    fireEvent.click(screen.getByRole("tab", { name: "思考活跃" }));
    expect(onChange.mock.calls.length).toBe(countBeforeStateToggle);
  });

  it("supports compact popover variant with species and palette pickers", () => {
    const onChange = vi.fn();
    render(
      <VeloAppearancePicker
        variant="popover"
        value={{ species: "nori", palette: "iris", mouth: "smile", iconStyle: "eyes" }}
        onChange={onChange}
      />
    );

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
    const veloBtn = screen.getByRole("button", { name: "Velo" });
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
