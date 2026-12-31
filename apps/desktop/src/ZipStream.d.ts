declare module "zip-stream" {
  import { Readable } from "node:stream";
  export default class ZipStream extends Readable {
    constructor(options: { zlib: { level: number } });
    entry(
      bytes: Buffer | Readable,
      options: { name: string; mode?: number; date?: Date },
      callback: (error: Error | null, entry?: { getName(): string }) => void
    ): void;
    finish(): void;
  }
}
