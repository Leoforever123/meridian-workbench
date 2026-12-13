import { Worker } from 'node:worker_threads';

interface PendingCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
}

export class LedgerWorkerClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();

  constructor(workerScriptUrl: URL | string, dataDir: string) {
    this.worker = new Worker(workerScriptUrl, {
      workerData: { dataDir },
    });

    this.worker.on(
      'message',
      (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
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
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
    });

    this.worker.on('exit', (code) => {
      if (code !== 0) {
        const err = new Error(`Ledger worker exited unexpectedly with code ${code}`);
        for (const [, p] of this.pending) {
          p.reject(err);
        }
        this.pending.clear();
      }
    });
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.worker.postMessage({ id, method, params });
    });
  }

  async shutdown(): Promise<void> {
    try {
      await this.call('shutdown');
    } catch {
      // ignore on teardown
    }
    await this.worker.terminate();
  }
}
