import type { VeloomApi } from "../../shared/src/types.js";

export interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition?: string;
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
  executeJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T>;
  capturePage(): Promise<{ toDataURL(): string }>;
}

declare global {
  interface Window {
    veloom: VeloomApi;
  }
}

export {};
