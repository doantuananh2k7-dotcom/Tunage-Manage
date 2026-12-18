import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Coalesced sequential disk persistence mutex:
 * Guarantees only one atomic `.tmp.<pid>.<counter>` -> `fs.rename` runs at a time,
 * coalescing concurrent flushes while ensuring every caller waits until a flush
 * containing its committed snapshot has finished writing to disk.
 */
export class AsyncPersistMutex {
  private readonly filePath: string;
  private readonly dirPath: string;
  private readonly baseName: string;
  private readonly serialize: () => string;

  private flushCounter = 0;
  private writing = false;
  private dirty = false;
  private activePromise: Promise<void> | null = null;
  private nextWaiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];

  constructor(filePath: string, serialize: () => string) {
    this.filePath = filePath;
    this.dirPath = path.dirname(filePath);
    this.baseName = path.basename(filePath);
    this.serialize = serialize;
  }

  async flush(): Promise<void> {
    this.dirty = true;

    if (!this.writing) {
      this.writing = true;
      this.activePromise = this.runLoop();
      return this.activePromise;
    }

    return new Promise<void>((resolve, reject) => {
      this.nextWaiters.push({ resolve, reject });
    });
  }

  async drain(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise;
    }
  }

  private async runLoop(): Promise<void> {
    try {
      await mkdir(this.dirPath, { recursive: true });

      while (this.dirty) {
        this.dirty = false;
        const waitersForThisPass = this.nextWaiters;
        this.nextWaiters = [];

        try {
          await this.writeAtomicSnapshot();
          for (const waiter of waitersForThisPass) {
            waiter.resolve();
          }
        } catch (error) {
          for (const waiter of waitersForThisPass) {
            waiter.reject(error);
          }
          throw error;
        }
      }
    } finally {
      this.writing = false;
      this.activePromise = null;
    }
  }

  private async writeAtomicSnapshot(): Promise<void> {
    const content = this.serialize();
    const tmpName = `.${this.baseName}.tmp.${process.pid}.${++this.flushCounter}`;
    const tmpPath = path.join(this.dirPath, tmpName);

    try {
      await writeFile(tmpPath, content, "utf8");
      let lastRenameError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await rename(tmpPath, this.filePath);
          return;
        } catch (err) {
          lastRenameError = err;
          const code =
            typeof err === "object" && err !== null && "code" in err
              ? String((err as { code?: unknown }).code)
              : "";
          if (code !== "EPERM" && code !== "EBUSY") {
            throw err;
          }
          await sleepMs(15 * (attempt + 1));
        }
      }
      throw lastRenameError;
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }
}
