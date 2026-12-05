import { useEffect, useRef, useState } from 'react';
import errorJa from '@upstream/public/locales/ja/Error.json';
import { type BoardState, toSolverInput } from './model';
import SolverWorker from './solver.worker?worker';

export interface SolveResult {
  /** probs[flag][cell]: flag は備品1,2,3 を対象にするかのビットマスク（上流と同じ） */
  probs: number[][];
  /** 上流と同じく、小数第1位(%)で丸めて最大のマスにフラグ */
  isMax: boolean[][];
  open: boolean[];
}

const errorMessages = errorJa as Record<string, string>;

const formatError = (error: string) => {
  const [key, ...args] = error.split(' ');
  const tmpl = errorMessages[key];
  if (tmpl === undefined) return error;
  return tmpl.replace(/\{\{error\.(\d+)\}\}/g, (_, i: string) => args[Number(i)] ?? '');
};

const computeIsMax = (probs: number[][], open: boolean[]) => {
  const round = (p: number) => Math.round(p * 1000) / 1000;
  return probs.map((cur) => {
    let max = 0;
    cur.forEach((p, i) => {
      if (!open[i] && round(p) > max) max = round(p);
    });
    return cur.map((p) => round(p) === max && round(p) > 0);
  });
};

/** 盤面が変わるたびに自動で確率計算する（実行中なら打ち切って再計算） */
export function useSolver(state: BoardState, paused: boolean) {
  const [result, setResult] = useState<SolveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const workerRef = useRef<Worker | null>(null);
  const busyRef = useRef(false);

  useEffect(() => () => workerRef.current?.terminate(), []);

  useEffect(() => {
    if (paused) return;
    const input = toSolverInput(state);
    const timer = window.setTimeout(() => {
      if (busyRef.current && workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      const worker = (workerRef.current ??= new SolverWorker());
      busyRef.current = true;
      setRunning(true);
      worker.onmessage = (e: MessageEvent<{ probs: number[][] | null; error: string }>) => {
        busyRef.current = false;
        setRunning(false);
        const { probs, error } = e.data;
        if (error !== '' || probs === null) {
          setError(formatError(error));
          setResult(null);
        } else {
          setError(null);
          setResult({ probs, isMax: computeIsMax(probs, input.open_map), open: input.open_map });
        }
      };
      worker.postMessage(input);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [state, paused]);

  return { result, error, running };
}
