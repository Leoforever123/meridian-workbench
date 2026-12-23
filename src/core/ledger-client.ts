import { Worker } from 'node:worker_threads';
import type { DshProgressEvent } from './dsh-runner.js';

interface PendingCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  onProgress?: (ev: DshProgressEvent) => void;
}

export class LedgerWorkerClient {
  readonly worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private terminated = false;
  private closing?: Promise<void>;
  private exitReason: Error | null = null;

  constructor(
    workerScriptUrl: URL | string,
    dataDir: string,
    dbFilename = 'meridian.sqlite',
    extraOptions?: {
      durableUserDataDir?: string;
      maintenanceIntervalMs?: number;
    }
  ) {
    this.worker = new Worker(workerScriptUrl, {
      workerData: {
        dataDir,
        dbFilename,
        durableUserDataDir: extraOptions?.durableUserDataDir,
        maintenanceIntervalMs: extraOptions?.maintenanceIntervalMs,
      },
    });

    this.worker.on(
      'message',
      (msg: {
        type?: string;
        id?: number;
        ok?: boolean;
        result?: unknown;
        error?: string;
        progress?: DshProgressEvent;
      }) => {
        if (msg.type === 'progress' && typeof msg.id === 'number' && msg.progress) {
          this.pending.get(msg.id)?.onProgress?.(msg.progress);
          return;
        }
        if (typeof msg.id !== 'number') return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          entry.reject(new Error(msg.error ?? 'Ledger worker call failed'));
        }
      }
    );

    this.worker.on('error', (err) => {
      this.exitReason = err;
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
    });

    this.worker.on('exit', (code) => {
      this.terminated = true;
      const err =
        this.exitReason ??
        new Error(`Ledger worker exited (code ${code ?? 'unknown'})`);
      this.exitReason = err;
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
    });
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    onProgress?: (ev: DshProgressEvent) => void
  ): Promise<T> {
    if (this.terminated || this.closing) {
      return Promise.reject(
        this.exitReason ?? new Error('Ledger worker is already terminated')
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        onProgress,
      });
      try {
        this.worker.postMessage({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  shutdown(): Promise<void> {
    return this.closing ??= this.stopWorker();
  }

  private async stopWorker(): Promise<void> {
    if (this.terminated) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.call('shutdown'),
        new Promise((resolve) => {
          // Allow the worker's 3s AI drain to finish before forced termination.
          timer = setTimeout(resolve, 5000);
        }),
      ]);
    } catch {
      // ignore on teardown
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.terminated = true;
    await this.worker.terminate();
  }
}
