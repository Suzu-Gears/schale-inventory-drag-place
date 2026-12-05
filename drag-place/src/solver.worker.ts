// 上流の wasm ソルバーをそのまま呼ぶだけの Worker（上流の ProbCalcWorker と同等）
import init, { solve } from '@upstream/public/wasm/wasm_solver.js';

let ready: Promise<unknown> | null = null;

self.addEventListener('message', async (e: MessageEvent) => {
  try {
    ready ??= init();
    await ready;
    const result = solve(e.data) as { probs: number[][]; error: string };
    self.postMessage(result);
  } catch (ex) {
    self.postMessage({ probs: null, error: ex instanceof Error ? ex.message : String(ex) });
  }
});
