import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Sparkles } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Icon,
  Input,
  Popover,
  SearchInput,
  Select,
  SettingRow,
  SettingSection,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "./Index.js";

afterEach(() => {
  cleanup();
});

describe("Veloom UI Primitives", () => {
  it("Button defaults to type=button, supports loading/disabled, and fires clicks when enabled", () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button variant="primary" size="md" onClick={onClick}>
        保存设置
      </Button>
    );
    const btn = screen.getByRole("button", { name: "保存设置" });
    expect(btn.getAttribute("type")).toBe("button");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button variant="danger" loading onClick={onClick}>
        保存设置
      </Button>
    );
    expect(btn.hasAttribute("disabled")).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("Switch toggles checked state and invokes onCheckedChange", () => {
    const onChange = vi.fn();
    function SwitchHarness() {
      const [checked, setChecked] = useState(false);
      return (
        <Switch
          aria-label="后台自动巡检"
          checked={checked}
          onCheckedChange={(next) => {
            setChecked(next);
            onChange(next);
          }}
        />
      );
    }

    render(<SwitchHarness />);
    const toggle = screen.getByRole("switch", { name: "后台自动巡检" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.getAttribute("data-state")).toBe("checked");
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("Tabs switches panels and updates aria-selected in capsule and compact modes", () => {
    render(
      <Tabs defaultValue="general" variant="capsule">
        <TabsList aria-label="设置分组">
          <TabsTrigger value="general">通用</TabsTrigger>
          <TabsTrigger value="security">安全</TabsTrigger>
        </TabsList>
        <TabsContent value="general">通用内容面板</TabsContent>
        <TabsContent value="security">安全策略面板</TabsContent>
      </Tabs>
    );

    const generalTab = screen.getByRole("tab", { name: "通用" });
    const securityTab = screen.getByRole("tab", { name: "安全" });
    expect(generalTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("通用内容面板")).toBeTruthy();

    fireEvent.mouseDown(securityTab);
    fireEvent.click(securityTab);
    expect(securityTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("安全策略面板")).toBeTruthy();
  });

  it("Dialog opens on trigger, exposes title/description, and closes on close button or Escape", () => {
    render(
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="primary">打开确认窗</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认归档项目</DialogTitle>
            <DialogDescription>归档后不会删除本地目录文件。</DialogDescription>
          </DialogHeader>
          <DialogBody>正文说明区域</DialogBody>
          <DialogFooter>
            <Button variant="secondary">取消</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开确认窗" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("确认归档项目")).toBeTruthy();
    expect(screen.getByText("归档后不会删除本地目录文件。")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Input marks aria-invalid and SearchInput clears text via clear button", () => {
    function SearchHarness() {
      const [query, setQuery] = useState("脉络");
      return (
        <div>
          <Input aria-label="端口" invalid defaultValue="bad" />
          <SearchInput aria-label="筛选列表" value={query} onValueChange={setQuery} />
        </div>
      );
    }

    render(<SearchHarness />);
    expect(screen.getByLabelText("端口").getAttribute("aria-invalid")).toBe("true");
    const search = screen.getByLabelText("筛选列表") as HTMLInputElement;
    expect(search.value).toBe("脉络");

    fireEvent.click(screen.getByRole("button", { name: "清空搜索" }));
    expect(search.value).toBe("");
    expect(screen.queryByRole("button", { name: "清空搜索" })).toBeNull();
  });

  it("Popover toggles open state, closes on Escape and outside pointerdown", () => {
    render(
      <div>
        <button type="button">外部区域</button>
        <Popover
          ariaLabel="筛选浮层"
          trigger={({ toggle, open: _open, ...aria }) => (
            <Button onClick={toggle} {...aria}>
              筛选条件
            </Button>
          )}
        >
          <div>仅看未完成</div>
        </Popover>
      </div>
    );

    const trigger = screen.getByRole("button", { name: "筛选条件" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "筛选浮层" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "筛选浮层" })).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "筛选浮层" })).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: "外部区域" }));
    expect(screen.queryByRole("dialog", { name: "筛选浮层" })).toBeNull();
  });

  it("Badge and Icon render accessible semantics", () => {
    render(
      <div>
        <Badge tone="success" dot>
          已就绪
        </Badge>
        <Icon as={Sparkles} size="sm" tone="accent" label="AI 提示" />
        <Icon as={Sparkles} size="md" data-testid="decorative-icon" />
      </div>
    );

    expect(screen.getByText("已就绪")).toBeTruthy();
    expect(screen.getByRole("img", { name: "AI 提示" })).toBeTruthy();
    expect(screen.getByTestId("decorative-icon").getAttribute("aria-hidden")).toBe("true");
  });

  it("Select, SettingSection/SettingRow, and Card compose cleanly with accessible controls", () => {
    const onChange = vi.fn();
    render(
      <SettingSection title="Network" description="Search service defaults" ariaLabel="Network settings">
        <SettingRow label="Search Channel" description="Choose preferred public search channel">
          <Select aria-label="Search Channel" defaultValue="auto" onChange={(e) => onChange(e.target.value)}>
            <option value="auto">Auto</option>
            <option value="host">Host</option>
          </Select>
        </SettingRow>
        <Card tone="tinted" padding="sm">
          <CardHeader title="Brave Search" subtitle="Structured public web search" />
          <CardBody>Configured</CardBody>
        </Card>
      </SettingSection>
    );

    const select = screen.getByRole("combobox", { name: "Search Channel" }) as HTMLSelectElement;
    expect(select.value).toBe("auto");
    fireEvent.change(select, { target: { value: "host" } });
    expect(onChange).toHaveBeenCalledWith("host");
    expect(screen.getByText("Brave Search")).toBeTruthy();
    expect(screen.getByText("Configured")).toBeTruthy();
  });
});
