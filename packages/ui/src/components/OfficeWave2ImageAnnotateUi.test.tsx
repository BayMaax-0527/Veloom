import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PromptAttachment } from "@veloom/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockVeloomClient } from "../services/VeloomClient.js";
import { ComposerAttachmentRail } from "./ChatAttachments.js";
import { ImageAnnotateLightbox } from "./ImageAnnotateLightbox.js";
import {
  applyRedactionsToImageData,
  computeAdaptiveMosaicBlockSize,
  computeCropPixelRect,
  rasterizeAnnotatedImage,
} from "./ImageAnnotateRaster.js";
import {
  applyEditedImageToPromptAttachment,
  buildAnnotatedFollowUpAttachment,
  clearImageAnnotateDrafts,
  disposeImageAnnotateDraft,
  getImageAnnotateDraft,
  getImageAnnotateDraftCount,
  MIN_REDACT_MOSAIC_BLOCK_PX,
  setImageAnnotateDraft,
} from "./ImageAnnotateTypes.js";
import { LoomiComposerImageChip } from "./LoomiComposerImageChip.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const BURNED_PNG_BASE64 = "QkVSTkVEX1BOR19EQVRB";
const BURNED_PNG_DATA_URL = `data:image/png;base64,${BURNED_PNG_BASE64}`;

function stubCanvasAndImage() {
  const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
    width: w,
    height: h,
    data: new Uint8ClampedArray(w * h * 4).fill(200),
  }));
  const putImageData = vi.fn();
  const drawImage = vi.fn();
  const strokeRect = vi.fn();
  const fillText = vi.fn();
  const clearRect = vi.fn();
  const mockCtx = {
    drawImage,
    clearRect,
    getImageData,
    putImageData,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    roundRect: vi.fn(),
    strokeRect,
    fillText,
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    lineCap: "round",
    lineJoin: "round",
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "middle",
  } as unknown as CanvasRenderingContext2D;

  const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(mockCtx);
  const toDataUrlSpy = vi
    .spyOn(HTMLCanvasElement.prototype, "toDataURL")
    .mockImplementation((type?: string) =>
      type === "image/jpeg" ? "data:image/jpeg;base64,SlBFRw==" : BURNED_PNG_DATA_URL
    );

  class MockImage {
    naturalWidth = 640;
    naturalHeight = 480;
    width = 640;
    height = 480;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = "";
    get src() {
      return this._src;
    }
    set src(value: string) {
      this._src = value;
      queueMicrotask(() => this.onload?.());
    }
  }
  const origImage = globalThis.Image;
  Object.defineProperty(globalThis, "Image", {
    configurable: true,
    writable: true,
    value: MockImage,
  });

  return {
    mockCtx,
    getImageData,
    putImageData,
    drawImage,
    toDataUrlSpy,
    restore() {
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
      Object.defineProperty(globalThis, "Image", {
        configurable: true,
        writable: true,
        value: origImage,
      });
    },
  };
}

describe("Wave 2: ImageAnnotateRaster pixel burn-in & privacy guarantees", () => {
  afterEach(() => {
    cleanup();
    clearImageAnnotateDrafts();
    vi.restoreAllMocks();
  });

  it("enforces adaptive mosaic block size >= 16px and irreversibly overwrites redacted pixels in ImageData", () => {
    expect(computeAdaptiveMosaicBlockSize(200, 120)).toBe(MIN_REDACT_MOSAIC_BLOCK_PX);
    expect(computeAdaptiveMosaicBlockSize(2240, 1400)).toBe(50);

    // Construct a 64x64 high-contrast alternating checkerboard pattern representing fine text
    const w = 64;
    const h = 64;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = (y * w + x) * 4;
        const bright = (x + y) % 2 === 0 ? 240 : 20;
        data[idx] = bright;
        data[idx + 1] = bright;
        data[idx + 2] = bright;
        data[idx + 3] = 255;
      }
    }
    const snapshotBefore = new Uint8ClampedArray(data);

    applyRedactionsToImageData(
      { width: w, height: h, data },
      [
        { style: "mosaic", rect: { x: 0.25, y: 0.25, w: 0.25, h: 0.25 } }, // px [16..32) x [16..32)
        { style: "solid_dark", rect: { x: 0.5, y: 0.5, w: 0.25, h: 0.25 } }, // px [32..48) x [32..48)
      ],
      w,
      h,
      { x: 0, y: 0, w, h }
    );

    // 1. Inside 16x16 mosaic block [16..32) x [16..32), every pixel is replaced by the uniform block mean (130)
    const mosaicValues = new Set<number>();
    let changedPixels = 0;
    for (let y = 16; y < 32; y += 1) {
      for (let x = 16; x < 32; x += 1) {
        const idx = (y * w + x) * 4;
        mosaicValues.add(data[idx]!);
        if (data[idx] !== snapshotBefore[idx]) changedPixels += 1;
      }
    }
    expect(mosaicValues.size).toBe(1);
    expect([...mosaicValues][0]).toBe(130);
    expect(changedPixels).toBe(16 * 16);

    // 2. Inside solid_dark block [32..48) x [32..48), every pixel is overwritten to solid dark RGB(17,24,39)
    for (let y = 32; y < 48; y += 1) {
      for (let x = 32; x < 48; x += 1) {
        const idx = (y * w + x) * 4;
        expect([data[idx], data[idx + 1], data[idx + 2], data[idx + 3]]).toEqual([17, 24, 39, 255]);
      }
    }

    // 3. Pixels outside redacted rects remain untouched
    expect(data[0]).toBe(snapshotBefore[0]);
    expect(data[4]).toBe(snapshotBefore[4]);
  });

  it("never leaves a single-pixel mosaic at the original color", () => {
    const buffer = { width: 1, height: 1, data: new Uint8ClampedArray([251, 137, 223, 255]) };
    applyRedactionsToImageData(buffer, [{ style: "mosaic", rect: { x: 0, y: 0, w: 1, h: 1 } }], 1, 1, {
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
    expect([...buffer.data]).toEqual([17, 24, 39, 255]);
  });
  it("averages the whole mosaic block before keeping a one-pixel crop intersection", async () => {
    const stub = stubCanvasAndImage();
    try {
      stub.getImageData.mockImplementation((_x, _y, width, height) => {
        const data = new Uint8ClampedArray(width * height * 4);
        data.set([251, 137, 223, 255], (15 * width + 31) * 4);
        return { width, height, data };
      });
      const result = await rasterizeAnnotatedImage({
        src: TINY_PNG_DATA_URL,
        crop: { x: 31 / 640, y: 15 / 480, w: 33 / 640, h: 17 / 480 },
        ops: [
          { id: "redact", kind: "redact", style: "mosaic", rect: { x: 0, y: 0, w: 32 / 640, h: 16 / 480 } },
        ],
      });
      expect([result.width, result.height]).toEqual([33, 17]);
      const [pixels, x, y] = stub.putImageData.mock.calls[0]!;
      expect([x, y]).toEqual([-31, -15]);
      const offset = (-y * pixels.width - x) * 4;
      // The original redaction's last 15 x 16 block has just one bright point.
      expect([...pixels.data.slice(offset, offset + 4)]).toEqual([1, 1, 1, 255]);
    } finally {
      stub.restore();
    }
  });

  it("rasterizes cropped physical-resolution PNG without EXIF and honors maxBytes fallback", async () => {
    const stub = stubCanvasAndImage();
    try {
      const cropRect = computeCropPixelRect(640, 480, { x: 0.25, y: 0.25, w: 0.5, h: 0.5 });
      expect(cropRect).toEqual({ x: 160, y: 120, w: 320, h: 240 });

      const result = await rasterizeAnnotatedImage({
        src: TINY_PNG_DATA_URL,
        crop: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
        ops: [
          { id: "r1", kind: "redact", style: "mosaic", rect: { x: 0.3, y: 0.3, w: 0.2, h: 0.2 } },
          { id: "s1", kind: "step", colorId: "red", x: 0.4, y: 0.4, index: 1 },
        ],
      });

      expect(stub.drawImage).toHaveBeenCalledWith(expect.anything(), 160, 120, 320, 240, 0, 0, 320, 240);
      expect(stub.getImageData).toHaveBeenCalledWith(0, 0, 320, 240);
      expect(stub.putImageData).toHaveBeenCalledTimes(1);
      expect(result.mimeType).toBe("image/png");
      expect(result.dataBase64).toBe(BURNED_PNG_BASE64);
      expect(result.width).toBe(320);
      expect(result.height).toBe(240);

      // Force JPEG fallback when PNG exceeds byte budget
      const compressed = await rasterizeAnnotatedImage({
        src: TINY_PNG_DATA_URL,
        crop: null,
        ops: [],
        maxBytes: 6,
      });
      expect(compressed.mimeType).toBe("image/jpeg");
    } finally {
      stub.restore();
    }
  });
});

describe("Wave 2: ImageAnnotateLightbox Mode A, Mode B, IME guard, and draft disposal", () => {
  afterEach(() => {
    cleanup();
    clearImageAnnotateDrafts();
    vi.restoreAllMocks();
  });

  it("Mode A (inspect): implicit clone on first stroke produces clean in-memory follow-up without mutating original", async () => {
    const stub = stubCanvasAndImage();
    const onClose = vi.fn();
    const onAsk = vi.fn();
    try {
      render(
        <ImageAnnotateLightbox
          mode="inspect"
          src={TINY_PNG_DATA_URL}
          alt="dashboard-shot.png"
          onClose={onClose}
          onAskWithAnnotations={onAsk}
        />
      );

      // Mode A must NOT expose Mode B redact/crop tools, and Ask CTA starts hidden until first stroke
      expect(screen.queryByRole("button", { name: "隐私打码" })).toBeNull();
      expect(screen.queryByRole("button", { name: "裁剪" })).toBeNull();
      expect(screen.queryByRole("button", { name: "带批注追问" })).toBeNull();

      // Switch to StepPin tool and drop ① on canvas
      fireEvent.click(screen.getByRole("button", { name: "序号标点 ①②③" }));
      const stage = document.querySelector("[data-annotate-stage]") as HTMLElement;
      fireEvent.pointerDown(stage, { button: 0, clientX: 120, clientY: 90, pointerId: 1 });

      // Implicit clone activates Ask CTA immediately
      const askBtn = await screen.findByRole("button", { name: "带批注追问" });
      expect(screen.getByText("1")).toBeTruthy();

      // Confirm follow-up produces new attachment with zero disk path/identity bindings
      fireEvent.click(askBtn);
      await waitFor(() => expect(onAsk).toHaveBeenCalledTimes(1));
      expect(onClose).toHaveBeenCalledTimes(1);

      const followUp = buildAnnotatedFollowUpAttachment(onAsk.mock.calls[0]![0], "dashboard-shot.png");
      expect(followUp.kind).toBe("image");
      expect(followUp.dataBase64).toBe(BURNED_PNG_BASE64);
      expect(followUp.path).toBeUndefined();
      expect(followUp.relativePath).toBeUndefined();
      expect(followUp.documentRef).toBeUndefined();
      expect(followUp.fileIdentity).toBeUndefined();
    } finally {
      stub.restore();
    }
  });

  it("Mode B (compose): redaction/crop clears path/relativePath/documentRef/fileIdentity, revokes temp path, and disposes draft on remove", async () => {
    const stub = stubCanvasAndImage();
    const revokeTempAttachmentPaths = vi.fn(async (_paths: string[]) => ({ ok: true, revokedCount: 1 }));
    const mock = installMockVeloomClient({
      chat: { revokeTempAttachmentPaths } as unknown as NonNullable<
        Parameters<typeof installMockVeloomClient>[0]
      >["chat"],
    });
    const onRemove = vi.fn();
    const onUpdate = vi.fn();
    const localImg: PromptAttachment = {
      id: "att-local-img-1",
      kind: "image",
      name: "invoice.png",
      mimeType: "image/png",
      dataBase64: TINY_PNG_BASE64,
      size: 68,
      path: "/Users/alice/Desktop/invoice.png",
      relativePath: "invoice.png",
      documentRef: { sourceId: "doc-1", revision: "rev-1" },
      fileIdentity: "fid-1",
      isExternal: true,
    };

    try {
      render(
        <ComposerAttachmentRail attachments={[localImg]} onRemove={onRemove} onUpdateAttachment={onUpdate} />
      );

      // Click thumbnail to open Mode B lightbox
      fireEvent.click(screen.getByRole("button", { name: "invoice.png，点击查看、打码或批注" }));
      expect(await screen.findByRole("button", { name: "隐私打码" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "裁剪" })).toBeTruthy();

      // Draw a privacy redaction rectangle
      fireEvent.click(screen.getByRole("button", { name: "隐私打码" }));
      const stage = document.querySelector("[data-annotate-stage]") as HTMLElement;
      const frame = document.querySelector("[data-annotate-frame]") as HTMLElement;
      vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        right: 400,
        bottom: 300,
        width: 400,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      fireEvent.pointerDown(stage, { button: 0, clientX: 40, clientY: 30, pointerId: 1 });
      fireEvent.pointerMove(stage, { button: 0, clientX: 200, clientY: 120, pointerId: 1 });
      fireEvent.pointerUp(stage, { button: 0, clientX: 200, clientY: 120, pointerId: 1 });

      // Privacy detach notice appears for local-disk attachment
      expect(await screen.findByText(/保存后将断开本地原图路径并剥离 EXIF/)).toBeTruthy();

      // Save edits
      fireEvent.click(screen.getByRole("button", { name: "保存脱敏与批注" }));
      await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));

      const [updatedId, updatedAtt] = onUpdate.mock.calls[0]! as [string, PromptAttachment];
      expect(updatedId).toBe("att-local-img-1");
      expect(updatedAtt.dataBase64).toBe(BURNED_PNG_BASE64);
      expect(updatedAtt.path).toBeUndefined();
      expect(updatedAtt.relativePath).toBeUndefined();
      expect(updatedAtt.documentRef).toBeUndefined();
      expect(updatedAtt.fileIdentity).toBeUndefined();
      expect(updatedAtt.isExternal).toBeUndefined();

      // Revoked temp authorization for the detached local path
      await waitFor(() =>
        expect(revokeTempAttachmentPaths).toHaveBeenCalledWith(["/Users/alice/Desktop/invoice.png"])
      );

      // Unsent draft exists for re-editing, then is immediately disposed on attachment removal
      expect(getImageAnnotateDraft("att-local-img-1")?.ops).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "移除图片 invoice.png" }));
      expect(onRemove).toHaveBeenCalledWith("att-local-img-1");
      expect(getImageAnnotateDraft("att-local-img-1")).toBeUndefined();
      expect(getImageAnnotateDraftCount()).toBe(0);

      // Shared path protection: do not revoke path if another attachment still references it
      const sharedPeer: PromptAttachment = {
        id: "att-file-2",
        kind: "file",
        name: "invoice.png",
        path: "/Users/alice/Desktop/invoice.png",
      };
      const sharedSanitized = applyEditedImageToPromptAttachment(
        localImg,
        { dataBase64: BURNED_PNG_BASE64, mimeType: "image/png", size: 15 },
        [localImg, sharedPeer]
      );
      expect(sharedSanitized.updatedAttachment.path).toBeUndefined();
      expect(sharedSanitized.revokedPath).toBeUndefined();
    } finally {
      mock.restore();
      stub.restore();
    }
  });

  it("guards Text annotation input against IME composition Enter/Escape and supports LoomiComposerImageChip", async () => {
    const stub = stubCanvasAndImage();
    const onClose = vi.fn();
    try {
      render(
        <ImageAnnotateLightbox
          mode="inspect"
          src={TINY_PNG_DATA_URL}
          alt="spec.png"
          onClose={onClose}
          onAskWithAnnotations={vi.fn()}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "文字批注" }));
      const stage = document.querySelector("[data-annotate-stage]") as HTMLElement;
      fireEvent.pointerDown(stage, { button: 0, clientX: 80, clientY: 60, pointerId: 1 });

      const textInput = await screen.findByPlaceholderText("输入批注文字后按回车…");
      fireEvent.change(textInput, { target: { value: "把这里改深色" } });

      // IME composing Enter (keyCode 229) must NOT commit prematurely or close modal
      fireEvent.keyDown(textInput, { key: "Enter", keyCode: 229, isComposing: true });
      expect(screen.getByPlaceholderText("输入批注文字后按回车…")).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      // IME composing Escape must NOT close modal
      fireEvent.keyDown(textInput, { key: "Escape", keyCode: 229, isComposing: true });
      expect(onClose).not.toHaveBeenCalled();

      // Non-composing Enter commits text op and keeps lightbox open
      fireEvent.keyDown(textInput, { key: "Enter", keyCode: 13, isComposing: false });
      expect(screen.queryByPlaceholderText("输入批注文字后按回车…")).toBeNull();
      expect(screen.getByText("把这里改深色")).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      cleanup();

      // Verify LoomiComposerImageChip Mode B edit + draft disposal on remove
      const onUpdateLoomi = vi.fn();
      const onRemoveLoomi = vi.fn();
      setImageAnnotateDraft("loomi-img-1", {
        originalSrc: TINY_PNG_DATA_URL,
        originalMimeType: "image/png",
        originalName: "receipt.png",
        ops: [{ id: "op1", kind: "step", colorId: "blue", x: 0.5, y: 0.5, index: 1 }],
        crop: null,
      });

      render(
        <LoomiComposerImageChip
          item={{
            id: "loomi-img-1",
            kind: "image",
            name: "receipt.png",
            mimeType: "image/png",
            dataBase64: TINY_PNG_BASE64,
            size: 68,
          }}
          disabled={false}
          onUpdate={onUpdateLoomi}
          onRemove={onRemoveLoomi}
        />
      );

      fireEvent.click(screen.getByRole("button", { name: "receipt.png，点击查看、打码或批注" }));
      expect(await screen.findByRole("button", { name: "保存脱敏与批注" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "保存脱敏与批注" }));
      await waitFor(() =>
        expect(onUpdateLoomi).toHaveBeenCalledWith(
          "loomi-img-1",
          expect.objectContaining({ dataBase64: BURNED_PNG_BASE64, mimeType: "image/png" })
        )
      );

      fireEvent.click(screen.getByRole("button", { name: "移除 receipt.png" }));
      expect(onRemoveLoomi).toHaveBeenCalledTimes(1);
      expect(getImageAnnotateDraft("loomi-img-1")).toBeUndefined();
      disposeImageAnnotateDraft("loomi-img-1");
    } finally {
      stub.restore();
    }
  });
});

describe("Wave 2: Live pixel-mosaic redaction preview & 100% opaque fallback regression", () => {
  afterEach(() => {
    cleanup();
    clearImageAnnotateDrafts();
    vi.restoreAllMocks();
  });

  it("mounts live redaction canvas above stage image, burns opaque pixel mosaic & solid cover on drag/commit, and unmounts on undo", async () => {
    // Provide a high-contrast alternating pixel pattern to verify real mosaic averaging in live preview
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let py = 0; py < h; py += 1) {
        for (let px = 0; px < w; px += 1) {
          const idx = (py * w + px) * 4;
          const v = (px + py) % 2 === 0 ? 240 : 20;
          data[idx] = v;
          data[idx + 1] = v;
          data[idx + 2] = v;
          data[idx + 3] = 255;
        }
      }
      return { width: w, height: h, data };
    });
    const putImageData = vi.fn();
    const drawImage = vi.fn();
    const clearRect = vi.fn();
    const mockCtx = {
      drawImage,
      clearRect,
      getImageData,
      putImageData,
      save: vi.fn(),
      restore: vi.fn(),
      globalCompositeOperation: "source-over",
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(mockCtx);

    render(
      <ImageAnnotateLightbox
        mode="compose"
        src={TINY_PNG_DATA_URL}
        alt="secret-doc.png"
        onClose={vi.fn()}
        onSaveComposeEdit={vi.fn()}
      />
    );

    // No redact ops initially -> live redaction canvas is not mounted
    expect(screen.queryByTestId("image-annotate-redact-canvas")).toBeNull();

    const frame = document.querySelector("[data-annotate-frame]") as HTMLElement;
    const stage = document.querySelector("[data-annotate-stage]") as HTMLElement;
    const img = frame.querySelector("img") as HTMLImageElement;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 400,
      width: 400,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Simulate decoded image dimensions
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 64 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 64 });
    Object.defineProperty(img, "complete", { configurable: true, value: true });
    fireEvent.load(img);

    // Switch to Redact tool and drag a 16x16 mosaic region [0.25..0.5, 0.25..0.5]
    fireEvent.click(screen.getByRole("button", { name: "隐私打码" }));
    fireEvent.pointerDown(stage, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(stage, { button: 0, clientX: 200, clientY: 200, pointerId: 1 });

    // Live redaction canvas mounts between <img> and <svg> and burns opaque pixel mosaic during drag
    const redactCanvas = await screen.findByTestId("image-annotate-redact-canvas");
    expect(redactCanvas.tagName).toBe("CANVAS");
    const svg = frame.querySelector("svg") as SVGSVGElement;
    expect(img.nextElementSibling).toBe(redactCanvas);
    expect(redactCanvas.nextElementSibling).toBe(svg);

    await waitFor(() => expect(putImageData).toHaveBeenCalled());
    const dragImageData = putImageData.mock.calls.at(-1)?.[0] as ImageData;
    expect(dragImageData.width).toBe(16);
    expect(dragImageData.height).toBe(16);
    // Every pixel in the 16x16 block is averaged to 130 with alpha = 255 (100% opaque)
    expect(dragImageData.data[0]).toBe(130);
    expect(dragImageData.data[3]).toBe(255);

    // While live canvas is active during drag, SVG renders only dashed outline (never opaque/semi-transparent fill)
    expect(svg.querySelectorAll("rect.redactDragOutline")).toHaveLength(1);
    expect(svg.querySelectorAll("rect.redactMosaicFill")).toHaveLength(0);

    // Commit drag -> canvas remains mounted with committed op, and SVG draws no fill rect over it
    fireEvent.pointerUp(stage, { button: 0, clientX: 200, clientY: 200, pointerId: 1 });
    await waitFor(() => {
      expect(screen.getByTestId("image-annotate-redact-canvas")).toBeTruthy();
      expect(svg.querySelectorAll("rect.redactDragOutline")).toHaveLength(0);
      expect(svg.querySelectorAll("rect.redactMosaicFill")).toHaveLength(0);
    });

    // Switch to solid_dark and add a second redaction -> burns 100% opaque RGB(17,24,39,255)
    putImageData.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "深色遮盖" }));
    fireEvent.pointerDown(stage, { button: 0, clientX: 200, clientY: 200, pointerId: 2 });
    fireEvent.pointerMove(stage, { button: 0, clientX: 300, clientY: 300, pointerId: 2 });
    fireEvent.pointerUp(stage, { button: 0, clientX: 300, clientY: 300, pointerId: 2 });

    await waitFor(() => expect(putImageData).toHaveBeenCalled());
    const darkImageData = putImageData.mock.calls.at(-1)?.[0] as ImageData;
    expect([
      darkImageData.data[0],
      darkImageData.data[1],
      darkImageData.data[2],
      darkImageData.data[3],
    ]).toEqual([17, 24, 39, 255]);
    expect(svg.querySelectorAll("rect.redactDarkFill")).toHaveLength(0);

    // Undo both redact ops -> redaction canvas unmounts cleanly
    const undoBtn = screen.getByRole("button", { name: /^撤销/ });
    fireEvent.click(undoBtn);
    expect(screen.getByTestId("image-annotate-redact-canvas")).toBeTruthy();
    fireEvent.click(undoBtn);
    await waitFor(() => expect(screen.queryByTestId("image-annotate-redact-canvas")).toBeNull());
  });

  it("mounts redaction canvas and uses 100% opaque SVG fallback when image pixels cannot be read", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    render(
      <ImageAnnotateLightbox
        mode="compose"
        src={TINY_PNG_DATA_URL}
        alt="tainted.png"
        onClose={vi.fn()}
        onSaveComposeEdit={vi.fn()}
      />
    );

    const frame = document.querySelector("[data-annotate-frame]") as HTMLElement;
    const stage = document.querySelector("[data-annotate-stage]") as HTMLElement;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 300,
      width: 400,
      height: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.click(screen.getByRole("button", { name: "隐私打码" }));
    fireEvent.pointerDown(stage, { button: 0, clientX: 40, clientY: 30, pointerId: 1 });
    fireEvent.pointerMove(stage, { button: 0, clientX: 200, clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(stage, { button: 0, clientX: 200, clientY: 120, pointerId: 1 });

    expect(await screen.findByTestId("image-annotate-redact-canvas")).toBeTruthy();
    const svg = frame.querySelector("svg") as SVGSVGElement;
    expect(svg.querySelectorAll("rect.redactMosaicFill")).toHaveLength(1);
  });
});
