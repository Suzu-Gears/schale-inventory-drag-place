import { useCallback, useRef, useState } from 'react';
import { type ItemDef, COLS, ROWS, clampPos, dims } from './model';

export type DragSource = { kind: 'tray'; type: number } | { kind: 'board'; id: string };

export interface DragInfo {
  source: DragSource;
  type: number;
  rotated: boolean;
  /** 押した位置（備品左上からのマス単位）。タップでの回転軸に使う。運ぶときは常に中心基準 */
  grabDx: number;
  grabDy: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
  pointerType: string;
}

export interface DragTarget {
  /** 盤上にスナップした位置。盤外なら null */
  pos: { row: number; col: number } | null;
  /** ゴーストの左上（client 座標）と1マスの大きさ */
  left: number;
  top: number;
  cell: number;
}

interface Options {
  defs: ItemDef[];
  boardRef: React.RefObject<HTMLElement>;
  onDrop: (info: DragInfo, target: DragTarget) => void;
  onTap: (info: DragInfo) => void;
}

/** タッチで指に隠れないよう、ドラッグ中のゴーストを少し上に浮かせる量（マス単位） */
const TOUCH_LIFT = 0.7;

export function computeTarget(info: DragInfo, defs: ItemDef[], board: HTMLElement | null): DragTarget {
  const rect = board?.getBoundingClientRect();
  const cell = rect ? rect.width / COLS : 60;
  const lift = info.moved && info.pointerType === 'touch' ? TOUCH_LIFT * cell : 0;
  const { h, w } = dims(defs[info.type], info.rotated);
  // 掴んだ場所によらず、備品の中心を指（カーソル）の下に置く。ドラッグ中の回転も中心まわりになる
  const left = info.x - (w / 2) * cell;
  const top = info.y - (h / 2) * cell - lift;
  if (!rect) return { pos: null, left, top, cell };
  const cx = left + (w * cell) / 2;
  const cy = top + (h * cell) / 2;
  const margin = cell * 0.4;
  const onBoard =
    cx >= rect.left - margin &&
    cx <= rect.right + margin &&
    cy >= rect.top - margin &&
    cy <= rect.bottom + margin;
  if (!onBoard) return { pos: null, left, top, cell };
  const col = Math.round((left - rect.left) / cell) + 1;
  const row = Math.round((top - rect.top) / cell) + 1;
  const pos = clampPos(row, col, h, w);
  return { pos: pos.row >= 1 && pos.row <= ROWS ? pos : null, left, top, cell };
}

export function useDrag({ defs, boardRef, onDrop, onTap }: Options) {
  const [drag, setDrag] = useState<DragInfo | null>(null);
  const dragRef = useRef<DragInfo | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const opts = useRef({ defs, onDrop, onTap });
  opts.current = { defs, onDrop, onTap };

  const start = useCallback(
    (
      e: React.PointerEvent,
      source: DragSource,
      type: number,
      rotated: boolean,
      grabDx: number,
      grabDy: number,
    ) => {
      if (e.button !== 0 || dragRef.current) return;
      e.preventDefault();
      // ドラッグ中の Space キーが、直前にフォーカスしたボタンを押してしまわないように
      (document.activeElement as HTMLElement | null)?.blur?.();
      const info: DragInfo = {
        source,
        type,
        rotated,
        grabDx,
        grabDy,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY,
        moved: false,
        pointerType: e.pointerType,
      };
      dragRef.current = info;
      setDrag(info);
      const pointerId = e.pointerId;
      const threshold = e.pointerType === 'mouse' ? 4 : 8;

      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId || !dragRef.current) return;
        ev.preventDefault();
        // ドラッグ中（左ボタンを押したまま）の右クリックで取り消す。
        // 押し足したボタンは pointerdown ではなく button=2 の pointermove として届く
        if (ev.pointerType === 'mouse' && ev.button === 2 && ev.buttons & 2) {
          cancelNow();
          return;
        }
        const cur = dragRef.current;
        const moved =
          cur.moved || Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) > threshold;
        const next = { ...cur, x: ev.clientX, y: ev.clientY, moved };
        dragRef.current = next;
        setDrag(next);
      };
      const cancelNow = () => {
        detach();
        dragRef.current = null;
        setDrag(null);
      };
      // 右クリックのメニューは出さない。OS によってはボタンを離したときに出るので少し長めに抑える
      const noMenu = (ev: Event) => ev.preventDefault();
      const detach = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', end);
        window.removeEventListener('pointercancel', end);
        setTimeout(() => window.removeEventListener('contextmenu', noMenu, true), 1000);
        cleanupRef.current = null;
      };
      const end = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        detach();
        const cur = dragRef.current;
        dragRef.current = null;
        setDrag(null);
        if (!cur || ev.type === 'pointercancel') return;
        if (!cur.moved) opts.current.onTap(cur);
        else opts.current.onDrop(cur, computeTarget(cur, opts.current.defs, boardRef.current));
      };
      window.addEventListener('pointermove', move, { passive: false });
      window.addEventListener('pointerup', end);
      window.addEventListener('pointercancel', end);
      if (e.pointerType === 'mouse') window.addEventListener('contextmenu', noMenu, true);
      cleanupRef.current = detach;
    },
    [boardRef],
  );

  /** ドラッグ中の備品を書き換える（キーボードでの回転・種類変更） */
  const update = useCallback((fn: (cur: DragInfo) => DragInfo) => {
    const cur = dragRef.current;
    if (!cur) return;
    const next = fn(cur);
    dragRef.current = next;
    setDrag(next);
  }, []);

  /** ドラッグを取り消す（何も変更しない） */
  const cancel = useCallback(() => {
    cleanupRef.current?.();
    dragRef.current = null;
    setDrag(null);
  }, []);

  return { drag, start, update, cancel };
}
