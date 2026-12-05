import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ITEM_COLORS, probBorder, probColor } from './colors';
import {
  canPlaceSomewhere,
  type BoardState,
  type ItemDef,
  type Placement,
  CELLS,
  COLS,
  ROWS,
  clamp,
  dims,
  effectiveOpen,
  findFreeSpot,
  fits,
  isSquare,
  newId,
  normalizePlacements,
  occupancy,
  placementDims,
  rotateAt,
} from './model';
import { type DragInfo, type DragTarget, computeTarget, useDrag } from './useDrag';
import { dataCommit, presetSig, presets } from './upstreamData';
import { type SolveResult, useSolver } from './useSolver';

const STORAGE_KEY = 'schale-drag-place/v1';

interface AppState extends BoardState {
  preset: number;
  /** 使った確定オープンの回数（空振りの数までが有効） */
  gUsed: number;
}

const fromPreset = (i: number): AppState => ({
  preset: i,
  defs: presets[i].items.map((it) => ({
    width: it.width,
    height: it.height,
    count: it.count ?? 1,
    name: it.name,
  })),
  placements: [],
  manualOpen: Array<boolean>(CELLS).fill(false),
  gUsed: 0,
});

interface Saved {
  sig: string;
  state: AppState;
  trayRotated: boolean[];
  /** 確定オープンの欄を使うか（確定オープンのないイベント向けに切れる） */
  gEnabled?: boolean;
}

const loadSaved = (): Saved | null => {
  try {
    const s = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Saved | null;
    // 上流のプリセットが変わった（＝新イベント）なら保存内容は捨てる
    if (!s || s.sig !== presetSig()) return null;
    const st = s.state;
    if (
      !Array.isArray(st.defs) ||
      st.defs.length !== 3 ||
      !Array.isArray(st.manualOpen) ||
      st.manualOpen.length !== CELLS ||
      !Array.isArray(st.placements)
    )
      return null;
    if (typeof st.gUsed !== 'number') st.gUsed = 0;
    return s;
  } catch {
    return null;
  }
};

interface History {
  past: AppState[];
  present: AppState;
  future: AppState[];
}

// ---------------------------------------------------------------------------

export default function App() {
  const saved = useMemo(loadSaved, []);
  const [hist, setHist] = useState<History>(() => ({
    past: [],
    present: saved?.state ?? fromPreset(0),
    future: [],
  }));
  const state = hist.present;
  const [trayRotated, setTrayRotated] = useState<boolean[]>(
    saved?.trayRotated ?? [false, false, false],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** キーボードでマスを開けるためのカーソル（マス番号）。null なら非表示 */
  const [cursor, setCursor] = useState<number | null>(null);
  const [editing, setEditing] = useState(false);
  const [gEnabled, setGEnabled] = useState(saved?.gEnabled ?? true);
  /** 確認待ちのプリセット番号（null なら確認ダイアログは閉じている） */
  // 確率をどの備品について表示するか（既定は全部 ON。プリセット変更・リセットで全部 ON に戻す）
  const [showProb, setShowProb] = useState([true, true, true]);
  const [pendingPreset, setPendingPreset] = useState<number | null>(null);
  const [pendingReset, setPendingReset] = useState(false);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ sig: presetSig(), state, trayRotated, gEnabled } satisfies Saved),
      );
    } catch {
      // 保存できなくても動作は続ける
    }
  }, [state, trayRotated, gEnabled]);

  const commit = useCallback((update: (s: AppState) => AppState | null) => {
    setHist((h) => {
      const next = update(h.present);
      if (!next || next === h.present) return h;
      return { past: [...h.past.slice(-99), h.present], present: next, future: [] };
    });
  }, []);
  const undo = useCallback(
    () =>
      setHist((h) =>
        h.past.length === 0
          ? h
          : { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] },
      ),
    [],
  );
  const redo = useCallback(
    () =>
      setHist((h) =>
        h.future.length === 0
          ? h
          : { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) },
      ),
    [],
  );

  const { result, error, running } = useSolver(state, false);
  // すぐ終わる計算では「計算中…」を出さない（ちらつき防止）
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!running) {
      setSlow(false);
      return;
    }
    const t = window.setTimeout(() => setSlow(true), 300);
    return () => window.clearTimeout(t);
  }, [running]);

  // ---- 盤面のサイズ ----
  const wrapRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLElement>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [cell, setCell] = useState(64);
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sideBySide = window.matchMedia('(width >= 1000px) and (orientation: landscape)');
    let cardsH = 0;
    const update = () => {
      const byWidth = Math.floor((el.clientWidth - 4) / COLS);
      let byHeight = Math.floor((window.innerHeight * 0.62) / ROWS);
      let max = 88;
      el.style.minHeight = '';
      const cards = trayRef.current?.querySelectorAll('.tray-card');
      if (sideBySide.matches && cards?.length) {
        // トレイを右に並べるときは、盤面の枠の下端が最後の備品カードの下端にそろう大きさにする
        // （確定オープンの欄は使ううちに高さが変わるので含めない）。ただし盤面が画面の縦に収まる範囲で。
        // 編集中はカードが伸び縮みするので前の高さを使う
        const top = el.getBoundingClientRect().top;
        if (!editingRef.current || cardsH === 0)
          cardsH = cards[cards.length - 1].getBoundingClientRect().bottom - top;
        const cs = getComputedStyle(el);
        const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        const byCards = Math.floor((cardsH - pad) / ROWS);
        const byViewport = Math.floor((window.innerHeight - (top + window.scrollY) - pad - 10) / ROWS);
        byHeight = Math.min(byCards, byViewport);
        max = 200;
        // マスの大きさを整数に丸めた分の端数は枠を伸ばして埋め、下端をぴったりそろえる
        if (byCards <= byViewport && byCards <= byWidth) el.style.minHeight = `${cardsH}px`;
      }
      setCell(clamp(Math.min(byWidth, byHeight), 30, max));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    if (trayRef.current) ro.observe(trayRef.current);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  const bump = (id: string) => setFlash((f) => ({ id, n: (f?.n ?? 0) + 1 }));

  // ---- 操作 ----
  const remaining = state.defs.map(
    (d, i) => d.count - state.placements.filter((p) => p.type === i).length,
  );
  // ---- 確定オープン ----
  // 空振り = 自分で開けたのに備品が載っていないマス。空振り1回ごとに確定オープンが1回たまる
  const misses = useMemo(() => {
    const occ = occupancy(state.defs, state.placements);
    return state.manualOpen.filter((v, i) => v && occ[i] === null).length;
  }, [state.defs, state.placements, state.manualOpen]);
  const gUsed = Math.min(state.gUsed, misses);
  const gLeft = misses - gUsed;
  const undiscovered = remaining.reduce((a, r) => a + Math.max(0, r), 0);
  // ため込んで、残り回数で未発見の備品をすべて見つけられるようになったら使う（シミュレーションで最も効率的）
  const gUseNow = gEnabled && gLeft > 0 && undiscovered > 0 && gLeft >= undiscovered;
  const toggleGUsed = (i: number) => commit((s) => ({ ...s, gUsed: i < gUsed ? i : i + 1 }));

  // 向きごとに、今の盤面のどこかに置けるか（置けない向きはトレイでグレーにする）
  const placeable = useMemo(
    () =>
      state.defs.map((_, i) => ({
        false: canPlaceSomewhere(state.defs, state.placements, i, false),
        true: canPlaceSomewhere(state.defs, state.placements, i, true),
      })),
    [state.defs, state.placements],
  );

  const rotatePlacement = (id: string, pr?: number, pc?: number) => {
    const p = state.placements.find((x) => x.id === id);
    if (!p) return;
    const next = rotateAt(state.defs, state.placements, p, pr ?? p.row, pc ?? p.col);
    if (!next) {
      bump(id);
      return;
    }
    commit((s) => ({ ...s, placements: s.placements.map((x) => (x.id === id ? next : x)) }));
  };

  const removePlacement = (id: string) => {
    commit((s) => ({ ...s, placements: s.placements.filter((x) => x.id !== id) }));
    setSelectedId((cur) => (cur === id ? null : cur));
  };

  const spawn = (type: number) => {
    if (remaining[type] <= 0) return;
    const spot = findFreeSpot(state.defs, state.placements, type, trayRotated[type]);
    if (!spot) return;
    const p: Placement = { ...spot, id: newId() };
    commit((s) => ({ ...s, placements: [...s.placements, p] }));
    setSelectedId(p.id);
  };

  const moveSelected = (dr: number, dc: number) => {
    const p = state.placements.find((x) => x.id === selectedId);
    if (!p) return;
    // 重なる場合はその先の空いている位置まで飛ばす
    for (let k = 1; k < Math.max(ROWS, COLS); k++) {
      const cand = { ...p, row: p.row + dr * k, col: p.col + dc * k };
      const { h, w } = placementDims(state.defs, cand);
      if (cand.row < 1 || cand.col < 1 || cand.row + h - 1 > ROWS || cand.col + w - 1 > COLS) break;
      if (fits(state.defs, state.placements, cand)) {
        commit((s) => ({ ...s, placements: s.placements.map((x) => (x.id === p.id ? cand : x)) }));
        return;
      }
    }
    bump(p.id);
  };

  const onDrop = (info: DragInfo, target: DragTarget) => {
    if (info.source.kind === 'board') {
      const id = info.source.id;
      if (!target.pos) {
        removePlacement(id);
        return;
      }
      // ドラッグ中に種類を変えた場合、変更先に残りがなければ元に戻す
      const orig = state.placements.find((x) => x.id === id);
      if (orig && orig.type !== info.type && remaining[info.type] <= 0) {
        bump(id);
        return;
      }
      const cand = { id, type: info.type, rotated: info.rotated, ...target.pos };
      if (fits(state.defs, state.placements, cand)) {
        commit((s) => ({ ...s, placements: s.placements.map((x) => (x.id === id ? cand : x)) }));
        setSelectedId(id);
      } else bump(id);
    } else {
      if (!target.pos || remaining[info.type] <= 0) return;
      const cand: Placement = { id: newId(), type: info.type, rotated: info.rotated, ...target.pos };
      if (fits(state.defs, state.placements, cand)) {
        commit((s) => ({ ...s, placements: [...s.placements, cand] }));
        setSelectedId(cand.id);
      }
    }
  };

  const onTap = (info: DragInfo) => {
    if (info.source.kind === 'board') {
      const p = state.placements.find((x) => x.id === (info.source as { id: string }).id);
      if (!p) return;
      setSelectedId(p.id);
      rotatePlacement(p.id, p.row + Math.floor(info.grabDy), p.col + Math.floor(info.grabDx));
    } else {
      // トレイの備品をタップ → その向きを「キーボードで出すときの向き」として覚える
      const t = info.type;
      setTrayRotated((r) => r.map((v, i) => (i === t ? info.rotated : v)));
    }
  };

  const { drag, start, update: updateDrag, cancel: cancelDrag } = useDrag({
    defs: state.defs,
    boardRef,
    onDrop,
    onTap,
  });

  // ---- ドラッグ中のキー操作（掴んでいる備品そのものを回転・種類変更） ----
  const rotateDrag = () =>
    updateDrag((d) => {
      if (isSquare(state.defs[d.type])) return d;
      if (d.source.kind === 'tray') {
        const t = d.type;
        setTrayRotated((r) => r.map((v, i) => (i === t ? !d.rotated : v)));
      }
      // 運んでいる備品は中心基準なので、中心まわりに縦横入れ替わる
      return { ...d, rotated: !d.rotated, moved: true };
    });

  const changeDragType = (to: (cur: number) => number | null) =>
    updateDrag((d) => {
      const orig =
        d.source.kind === 'board'
          ? state.placements.find((x) => x.id === (d.source as { id: string }).id)
          : undefined;
      const available = (t: number) => t === orig?.type || remaining[t] > 0;
      const t = to(d.type);
      if (t === null || t === d.type || !available(t)) return d;
      const rotated = t === orig?.type ? orig.rotated : trayRotated[t];
      return { ...d, type: t, rotated, moved: true };
    });

  const cycleDragType = (dir: number) =>
    changeDragType((cur) => {
      const n = state.defs.length;
      const orig =
        drag?.source.kind === 'board'
          ? state.placements.find((x) => x.id === (drag.source as { id: string }).id)
          : undefined;
      for (let k = 1; k < n; k++) {
        const t = (((cur + dir * k) % n) + n) % n;
        if (t === orig?.type || remaining[t] > 0) return t;
      }
      return null;
    });
  const target = drag?.moved ? computeTarget(drag, state.defs, boardRef.current) : null;

  const toggleCell = (idx: number) => {
    setSelectedId(null);
    commit((s) => ({ ...s, manualOpen: s.manualOpen.map((v, i) => (i === idx ? !v : v)) }));
  };

  const applyPreset = (i: number) => {
    setPendingPreset(null);
    setSelectedId(null);
    setShowProb([true, true, true]);
    commit(() => fromPreset(i));
  };

  // 配置済み・開けたマスがあるときは確認してからプリセットを変える
  const dirty = state.placements.length > 0 || state.manualOpen.some((v) => v);

  const requestPreset = (i: number) => {
    if (i === state.preset) return;
    if (dirty) setPendingPreset(i);
    else applyPreset(i);
  };

  const reset = () => {
    setPendingReset(false);
    setSelectedId(null);
    setShowProb([true, true, true]);
    commit((s) =>
      s.placements.length === 0 && s.manualOpen.every((v) => !v) && s.gUsed === 0
        ? null
        : { ...s, placements: [], manualOpen: Array<boolean>(CELLS).fill(false), gUsed: 0 },
    );
  };

  // リセットもプリセット変更と同じく、配置済み・開けたマスがあるときは確認する
  const requestReset = () => {
    if (dirty) setPendingReset(true);
    else reset();
  };

  const editDef = (type: number, patch: Partial<ItemDef>) => {
    commit((s) => {
      const defs = s.defs.map((d, i) => (i === type ? { ...d, ...patch } : d));
      return { ...s, defs, placements: normalizePlacements(defs, s.placements) };
    });
  };

  /** 確率が最も高い（太枠の）マスの一覧。無ければ開いていない最初のマスだけ */
  const bestCells = () => {
    const open = effectiveOpen(state);
    const isMax = result && flag > 0 ? result.isMax[flag] : null;
    const tops = isMax ? isMax.flatMap((m, i) => (m && !open[i] ? [i] : [])) : [];
    if (tops.length > 0) return tops;
    const closed = open.findIndex((v) => !v);
    return [closed >= 0 ? closed : Math.floor(CELLS / 2)];
  };
  /** カーソルの最初の位置 */
  const bestCell = () => bestCells()[0];
  // 備品を選んだり、マウス・指で操作したりしたらカーソルは消す
  useEffect(() => {
    if (selectedId) setCursor(null);
  }, [selectedId]);
  useEffect(() => {
    const hide = () => setCursor(null);
    window.addEventListener('pointerdown', hide);
    return () => window.removeEventListener('pointerdown', hide);
  }, []);

  // ---- キーボード ----
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    if (pendingPreset !== null || pendingReset) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPendingPreset(null);
        setPendingReset(false);
      }
      return; // ダイアログ表示中は盤面を操作しない（Enter / Tab はボタンに任せる）
    }
    if (drag) {
      const k = e.key;
      if ([' ', 'r', 'R', 'ArrowUp', 'ArrowDown', 'w', 's'].includes(k)) {
        e.preventDefault();
        rotateDrag();
      } else if (['ArrowLeft', 'a'].includes(k)) {
        e.preventDefault();
        cycleDragType(-1);
      } else if (['ArrowRight', 'd'].includes(k)) {
        e.preventDefault();
        cycleDragType(1);
      } else if (['1', '2', '3'].includes(k)) {
        e.preventDefault();
        changeDragType(() => Number(k) - 1);
      } else if (k === 'Escape') {
        e.preventDefault();
        cancelDrag();
      }
      return; // ドラッグ中は盤上の備品を動かさない
    }
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod || e.altKey) return;
    if (['1', '2', '3'].includes(e.key)) {
      e.preventDefault();
      spawn(Number(e.key) - 1);
      return;
    }
    if (e.key === 'Tab' && state.placements.length === 0) {
      // 盤面に備品がないとき：確率が最も高いマスにカーソルを出す（同率が複数あれば Tab で順に移る）
      e.preventDefault();
      const tops = bestCells();
      const at = cursor === null ? -1 : tops.indexOf(cursor);
      const n = tops.length;
      const next = at < 0 ? (e.shiftKey ? n - 1 : 0) : e.shiftKey ? (at - 1 + n) % n : (at + 1) % n;
      setCursor(tops[next]);
      return;
    }
    if (e.key === 'Tab' && state.placements.length > 0) {
      e.preventDefault();
      const idx = state.placements.findIndex((p) => p.id === selectedId);
      const n = state.placements.length;
      const next = e.shiftKey ? (idx <= 0 ? n - 1 : idx - 1) : (idx + 1) % n;
      setSelectedId(state.placements[next].id);
      setCursor(null);
      return;
    }
    const arrows: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      w: [-1, 0],
      s: [1, 0],
      a: [0, -1],
      d: [0, 1],
    };
    const dir = arrows[e.key];
    if (!selectedId) {
      // 備品を選んでいないとき：矢印でマスのカーソルを動かし、Space / Enter でそのマスを開ける
      if (dir) {
        e.preventDefault();
        if (cursor === null) setCursor(bestCell());
        else {
          const row = clamp(Math.floor(cursor / COLS) + dir[0], 0, ROWS - 1);
          const col = clamp((cursor % COLS) + dir[1], 0, COLS - 1);
          setCursor(row * COLS + col);
        }
      } else if ((e.key === ' ' || e.key === 'Enter') && cursor !== null) {
        e.preventDefault();
        toggleCell(cursor);
      } else if (e.key === 'Escape') {
        setCursor(null);
      }
      return;
    }
    if (dir) {
      e.preventDefault();
      moveSelected(dir[0], dir[1]);
    } else if (e.key === 'r' || e.key === 'R' || e.key === ' ') {
      e.preventDefault();
      rotatePlacement(selectedId);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removePlacement(selectedId);
    } else if (e.key === 'Escape' || e.key === 'Enter') {
      setSelectedId(null);
    }
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // ---- 描画 ----
  // 確率表示は常に備品1〜3すべてを対象にする（上流のビットマスクで 0b111）
  const flag = showProb.reduce((acc, on, i) => (on ? acc | (1 << i) : acc), 0);

  return (
    <div className="app">
      <header className="toolbar">
        <h1>
          在庫管理計算機 <small>ドラッグ配置版</small>
        </h1>
        <div className="preset">
          <select
            value={state.preset}
            onChange={(e) => requestPreset(Number(e.target.value))}
            aria-label="プリセット（何周目か）"
          >
            {presets.map((p, i) => (
              <option key={i} value={i}>
                {p.label}
              </option>
            ))}
          </select>
          <button type="button" onClick={requestReset} title="盤面をリセット（元に戻せます）">
            リセット
          </button>
        </div>
        <div className="probtoggles" role="group" aria-label="確率を表示する備品">
          <span>計算対象</span>
          {showProb.map((on, i) => (
            <button
              key={i}
              type="button"
              className={`probtoggle ${on ? 'on' : ''}`}
              style={{ '--c': ITEM_COLORS[i].light, '--cd': ITEM_COLORS[i].dark } as React.CSSProperties}
              aria-pressed={on}
              title={`備品${i + 1}を確率の対象に${on ? '含めている' : '含めていない'}（クリックで切替）`}
              onClick={(e) => {
                setShowProb((v) => v.map((x, j) => (j === i ? !x : x)));
                // マウスで押したあとにフォーカスが残ると、Space（回転）でこのボタンが押されてしまう
                if (e.detail > 0) e.currentTarget.blur();
              }}
            >
              {i + 1}
            </button>
          ))}
        </div>
        <div className="actions">
          <button type="button" onClick={undo} disabled={hist.past.length === 0} title="元に戻す (Ctrl+Z)" aria-label="元に戻す">
            <UndoIcon />
          </button>
          <button type="button" onClick={redo} disabled={hist.future.length === 0} title="やり直す (Ctrl+Shift+Z)" aria-label="やり直す">
            <UndoIcon flip />
          </button>
        </div>
        <div className={`status ${error ? 'err' : ''}`} aria-live="polite">
          {error ? 'エラー' : slow ? '計算中…' : ''}
        </div>
      </header>

      {error && <div className="error">{error}</div>}

      <main className="layout">
        <div className="board-wrap" ref={wrapRef}>
          <Board
            boardRef={boardRef}
            cell={cell}
            state={state}
            result={result}
            flag={flag}
            drag={drag}
            target={target}
            selectedId={selectedId}
            cursor={cursor}
            flash={flash}
            onCellTap={toggleCell}
            onPieceDown={(e, p) => {
              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
              start(
                e,
                { kind: 'board', id: p.id },
                p.type,
                p.rotated,
                (e.clientX - rect.left) / cell,
                (e.clientY - rect.top) / cell,
              );
            }}
          />
        </div>

        <section
          ref={trayRef}
          className={`tray ${drag?.source.kind === 'board' && drag.moved ? 'dropzone' : ''}`}>
          {drag?.source.kind === 'board' && drag.moved && (
            <div className={`dropzone-label ${target && !target.pos ? 'active' : ''}`}>
              盤面の外で離すと外します
            </div>
          )}
          {state.defs.map((def, i) => (
            <TrayCard
              key={i}
              index={i}
              def={def}
              unknownCount={presets[state.preset]?.items[i]?.count === null}
              remaining={remaining[i]}
              placeable={placeable[i]}
              cell={clamp(Math.round(cell * 0.42), 14, 30)}
              maxLong={Math.max(...state.defs.map((d) => Math.max(d.width, d.height)))}
              editing={editing}
              onEdit={(patch) => editDef(i, patch)}
              onPieceDown={(e, rotated, grabDx, grabDy) => {
                setTrayRotated((r) => r.map((v, j) => (j === i ? rotated : v)));
                start(e, { kind: 'tray', type: i }, i, rotated, grabDx, grabDy);
              }}
            />
          ))}
          <GuaranteedBar
            enabled={gEnabled}
            onEnabledChange={setGEnabled}
            misses={misses}
            used={gUsed}
            left={gLeft}
            undiscovered={undiscovered}
            useNow={gUseNow}
            onToggle={toggleGUsed}
          />
          <button type="button" className="edit-toggle" onClick={() => setEditing((v) => !v)}>
            {editing ? 'サイズ・個数の編集を閉じる' : 'サイズ・個数を編集'}
          </button>
        </section>
      </main>

      {drag?.moved && target && <Ghost def={state.defs[drag.type]} drag={drag} target={target} />}
      {drag?.moved && drag.pointerType === 'mouse' && (
        <DragKeyHint canRotate={!isSquare(state.defs[drag.type])} />
      )}

      {pendingPreset !== null && (
        <ConfirmDialog
          title="プリセットを変更しますか？"
          message={`「${presets[state.preset]?.label ?? ''}」→「${presets[pendingPreset]?.label ?? ''}」に変更すると、置いた備品（${state.placements.length}個）と開けたマスはリセットされます。`}
          note="変更後も「元に戻す」ボタンで戻せます。"
          confirmLabel="変更する"
          onConfirm={() => applyPreset(pendingPreset)}
          onCancel={() => setPendingPreset(null)}
        />
      )}

      {pendingReset && (
        <ConfirmDialog
          title="盤面をリセットしますか？"
          message={`置いた備品（${state.placements.length}個）と開けたマスがリセットされます。`}
          note="リセット後も「元に戻す」ボタンで戻せます。"
          confirmLabel="リセットする"
          onConfirm={reset}
          onCancel={() => setPendingReset(false)}
        />
      )}

      <Help />

      <footer>
        確率計算・備品データは{' '}
        <a href="https://schale-inventory-management.terry-u16.net/" target="_blank" rel="noreferrer">
          在庫管理計算機
        </a>{' '}
        (
        <a href="https://github.com/terry-u16/schale-inventory-management" target="_blank" rel="noreferrer">
          terry-u16/schale-inventory-management
        </a>
        , MIT License) を利用しています。
        <DataSourceNote />
        <span className="commit">
          ソースコード：
          <a href="https://github.com/Suzu-Gears/schale-inventory-drag-place" target="_blank" rel="noreferrer">
            Suzu-Gears/schale-inventory-drag-place
          </a>
        </span>
      </footer>
    </div>
  );
}

// ---------------------------------------------------------------------------

interface BoardProps {
  boardRef: React.RefObject<HTMLDivElement>;
  cell: number;
  state: BoardState;
  result: SolveResult | null;
  flag: number;
  drag: DragInfo | null;
  target: DragTarget | null;
  selectedId: string | null;
  flash: { id: string; n: number } | null;
  cursor: number | null;
  onCellTap: (idx: number) => void;
  onPieceDown: (e: React.PointerEvent, p: Placement) => void;
}

function Board(props: BoardProps) {
  const { boardRef, cell, state, result, flag, drag, target, selectedId, flash, cursor } = props;
  const open = effectiveOpen(state);
  const probs = result && flag > 0 ? result.probs[flag] : null;
  const isMax = result && flag > 0 ? result.isMax[flag] : null;
  let maxProb = 0;
  if (probs) probs.forEach((p, i) => !open[i] && p > maxProb && (maxProb = p));

  // ドラッグ中のプレビュー
  let preview: { row: number; col: number; h: number; w: number; ok: boolean } | null = null;
  if (drag?.moved && target?.pos) {
    const { h, w } = dims(state.defs[drag.type], drag.rotated);
    const id = drag.source.kind === 'board' ? drag.source.id : undefined;
    preview = {
      ...target.pos,
      h,
      w,
      ok: fits(state.defs, state.placements, { id, type: drag.type, rotated: drag.rotated, ...target.pos }),
    };
  }
  const occ = occupancy(state.defs, state.placements);

  return (
    <div
      className="board"
      ref={boardRef}
      style={{ width: cell * COLS, height: cell * ROWS, '--cell': `${cell}px` } as React.CSSProperties}
    >
      {Array.from({ length: CELLS }, (_, i) => {
        const row = Math.floor(i / COLS);
        const col = i % COLS;
        const prob = probs?.[i] ?? 0;
        const best = !open[i] && (isMax?.[i] ?? false);
        const style: React.CSSProperties = {
          left: col * cell,
          top: row * cell,
          background: open[i] ? undefined : probColor(probs ? flag : 0, maxProb > 0 ? clamp(prob / maxProb, 0, 1) : 0),
          borderColor: best ? probBorder(flag) : undefined,
        };
        return (
          <button
            type="button"
            key={i}
            className={`cell ${open[i] ? 'open' : ''} ${best ? 'best' : ''} ${occ[i] ? 'covered' : ''}`}
            style={style}
            onClick={() => props.onCellTap(i)}
            aria-label={`${row + 1}行${col + 1}列${open[i] ? '（開）' : ''}`}
          >
            {!open[i] && probs ? `${(Math.round(prob * 1000) / 10).toFixed(1)}%` : ''}
          </button>
        );
      })}

      {state.placements.map((p) => {
        const { h, w } = placementDims(state.defs, p);
        const c = ITEM_COLORS[p.type];
        const dragging = drag?.moved && drag.source.kind === 'board' && drag.source.id === p.id;
        const shaking = flash?.id === p.id;
        return (
          <div
            key={`${p.id}-${shaking ? flash.n : 0}`}
            className={`piece ${selectedId === p.id ? 'selected' : ''} ${dragging ? 'dragging' : ''} ${shaking ? 'shake' : ''}`}
            style={
              {
                left: (p.col - 1) * cell,
                top: (p.row - 1) * cell,
                width: w * cell,
                height: h * cell,
                '--c': c.light,
                '--cd': c.dark,
              } as React.CSSProperties
            }
            onPointerDown={(e) => props.onPieceDown(e, p)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <span>{p.type + 1}</span>
          </div>
        );
      })}

      {preview && (
        <div
          className={`preview ${preview.ok ? 'ok' : 'ng'}`}
          style={{
            left: (preview.col - 1) * cell,
            top: (preview.row - 1) * cell,
            width: preview.w * cell,
            height: preview.h * cell,
          }}
        />
      )}

      {cursor !== null && (
        <div
          className="cell-cursor"
          style={{ left: (cursor % COLS) * cell, top: Math.floor(cursor / COLS) * cell, width: cell, height: cell }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}

function Ghost({ def, drag, target }: { def: ItemDef; drag: DragInfo; target: DragTarget }) {
  const { h, w } = dims(def, drag.rotated);
  const c = ITEM_COLORS[drag.type];
  const removing = !target.pos && drag.source.kind === 'board';
  return (
    <div
      className={`ghost ${removing ? 'removing' : ''} ${!target.pos ? 'off' : ''}`}
      style={
        {
          left: target.left,
          top: target.top,
          width: w * target.cell,
          height: h * target.cell,
          '--cell': `${target.cell}px`,
          '--c': c.light,
          '--cd': c.dark,
        } as React.CSSProperties
      }
    >
      {removing ? '✕' : drag.type + 1}
    </div>
  );
}

interface TrayCardProps {
  index: number;
  def: ItemDef;
  unknownCount: boolean;
  remaining: number;
  /** 向き（rotated）ごとに盤面のどこかに置けるか */
  placeable: { false: boolean; true: boolean };
  cell: number;
  /** 全種類の中で一番長い辺（マス数）。カード間で備品の縮尺を揃えるために使う */
  maxLong: number;
  editing: boolean;
  onEdit: (patch: Partial<ItemDef>) => void;
  /** grabDx/grabDy: 掴んだ点（備品左上からのマス単位） */
  onPieceDown: (e: React.PointerEvent, rotated: boolean, grabDx: number, grabDy: number) => void;
}

/** トレイの1種類分。縦向き・横向きを両方並べ、欲しい向きをそのまま掴めるようにする */
function TrayCard(props: TrayCardProps) {
  const { index, def, remaining, cell, editing } = props;
  const c = ITEM_COLORS[index];
  const empty = remaining <= 0;
  // 縦長（または正方形）を先、横長を後に並べる（上流の「縦」「横」ボタンと同じ順）
  const verticalRotated = def.height >= def.width ? false : true;
  const orientations = isSquare(def) ? [false] : [verticalRotated, !verticalRotated];

  // 横に並べて入りきらなければ縦に積む（境目の向きも変わる）
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyW, setBodyW] = useState(0);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBodyW(el.clientWidth));
    ro.observe(el);
    setBodyW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // 掴める範囲は縦向き・横向きで「きっちり半分ずつ」。備品はそれぞれの半分の中央に置く。
  // 半分に収まる大きさ（全カード共通の最長辺 maxLong 基準）に縮め、縮めすぎになるなら上下に積む。
  const PAD_X = 8;
  const maxLong = props.maxLong;
  const rowCell = Math.floor((bodyW / 2 - 2 * PAD_X) / maxLong);
  const stacked = bodyW > 0 && rowCell < Math.max(12, Math.round(cell * 0.75));
  // 上下に積むと高さを食うので一回り小さく描く（掴める範囲は半分ずつ確保されるので操作性は変わらない）
  const tc =
    bodyW === 0
      ? cell
      : stacked
        ? Math.max(10, Math.min(Math.floor((bodyW - 2 * PAD_X) / maxLong), Math.round(cell * 0.75)))
        : Math.min(cell, rowCell);
  const PAD_Y = stacked ? 4 : 6;
  const half = maxLong * tc + 2 * PAD_Y;
  return (
    <div className={`tray-card ${empty ? 'empty' : ''}`} style={{ '--c': c.light, '--cd': c.dark } as React.CSSProperties}>
      <div className="tray-head" title={def.name}>
        <kbd className="keycap" title={`キーボードの ${index + 1} キーで盤面に出せます`}>
          {index + 1}
        </kbd>
        <span className="item-label">備品{index + 1}</span>
        <span className="count">
          <span className="count-label">残り</span>
          <b>{remaining}</b>/{def.count}
          {props.unknownCount && <em title="上流で数量不明とされています">?</em>}
        </span>
      </div>
      <div
        ref={bodyRef}
        className={`tray-body ${stacked ? 'stacked' : 'row'} n${orientations.length}`}
        style={{ minHeight: stacked ? half * 2 : half }}
      >
        {orientations.map((rotated, k) => {
          const { h, w } = dims(def, rotated);
          // 残っていても、今の盤面に置ける場所がない向きは掴めないようにする
          const blocked = !empty && !props.placeable[String(rotated) as 'false' | 'true'];
          const off = empty || blocked;
          return (
            // 備品の周りの空白も含めた「スロット」全体で掴める。境目は2つの備品の隙間の中間
            <div
              key={String(rotated)}
              className={`tray-slot slot-${k} ${blocked ? 'blocked' : ''}`}
              style={{ padding: `${PAD_Y}px ${PAD_X}px` }}
              onPointerDown={
                off
                  ? undefined
                  : // 運ぶときは常に備品の中心が指（カーソル）の下に来る
                    (e) => props.onPieceDown(e, rotated, w / 2, h / 2)
              }
              onContextMenu={(e) => e.preventDefault()}
              title={
                empty
                  ? 'すべて配置済みです'
                  : blocked
                    ? 'この向きで置ける場所が盤面にありません'
                    : `ドラッグで配置（${h > w ? '縦' : w > h ? '横' : ''}）`
              }
            >
              <div
                className="piece tray-piece"
                style={{ width: w * tc, height: h * tc, '--cell': `${tc}px` } as React.CSSProperties}
              />
            </div>
          );
        })}
      </div>
      {editing && (
        <div className="tray-edit">
          <Stepper label="縦" value={def.height} min={1} max={4} onChange={(v) => props.onEdit({ height: v })} />
          <Stepper label="横" value={def.width} min={1} max={4} onChange={(v) => props.onEdit({ width: v })} />
          <Stepper label="個数" value={def.count} min={0} max={7} onChange={(v) => props.onEdit({ count: v })} />
        </div>
      )}
    </div>
  );
}

function Stepper(props: { label: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  const { label, value, min, max, onChange } = props;
  return (
    <div className="stepper">
      <span>{label}</span>
      <button type="button" onClick={() => onChange(value - 1)} disabled={value <= min}>
        −
      </button>
      <b>{value}</b>
      <button type="button" onClick={() => onChange(value + 1)} disabled={value >= max}>
        ＋
      </button>
    </div>
  );
}

function Help() {
  const k = (...keys: string[]) => keys.map((key) => <kbd key={key}>{key}</kbd>);
  return (
    <details className="help">
      <summary>使い方</summary>
      <ol className="help-steps">
        <li>上の「プリセット」で、今が何周目かを選ぶ</li>
        <li>ゲームで開けたマスを、盤面でもタップして開ける</li>
        <li>出てきた備品を、下の置き場から同じ向きのものを選んで盤面へドラッグ（置いたマスは自動で開いた扱い）</li>
        <li>
          各マスの数字は、そこに備品がある確率。確率が最も高いマスは<b>太枠</b>で強調されます
        </li>
      </ol>
      <p className="help-note">
        2〜4 を繰り返します。確率は盤面を変えるたびに自動で計算し直します。上の「計算対象 1 2 3」で確率に含める備品をON/OFF できます（例: 小さい備品を無視して大きい備品を狙う）。プリセット変更・リセットで全部 ON に戻ります。
      </p>

      <p className="help-note">
        <b>確定オープン</b>: 空振り（何もないマスを開けて盤面でタップ）するたびに、置き場の下に ○ が 1 つ増えます。ゲームで使ったら ○ をタップしてチェックします。使いどきになると欄が強調されます（詳しくは末尾の「確定オープンの使い方」）。確定オープンのないイベントでは、欄のチェックを外してください。
      </p>

      <table className="help-table">
        <thead>
          <tr>
            <th>操作</th>
            <th>タッチ・マウス</th>
            <th className="kb">キーボード</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>マスを開ける</th>
            <td>空きマスをタップ（もう一度で戻す）</td>
            <td className="kb">
              {k('←↑↓→')} でカーソルを動かして {k('Space')} か {k('Enter')}（備品を選んでいるときは {k('Esc')} で解除してから）。備品を置く前は {k('Tab')} で確率が最も高いマスへ
            </td>
          </tr>
          <tr>
            <th>置く</th>
            <td>置き場から盤面へドラッグ</td>
            <td className="kb">{k('1', '2', '3')}</td>
          </tr>
          <tr>
            <th>動かす</th>
            <td>置いた備品をドラッグ</td>
            <td className="kb">
              {k('←↑↓→')} または {k('W', 'A', 'S', 'D')}
            </td>
          </tr>
          <tr>
            <th>回す</th>
            <td>置いた備品をタップ（タップしたマスを軸に回る）</td>
            <td className="kb">{k('R', 'Space')}</td>
          </tr>
          <tr>
            <th>外す</th>
            <td>盤面の外へドラッグ</td>
            <td className="kb">{k('Delete')}</td>
          </tr>
          <tr className="kb">
            <th>選ぶ</th>
            <td>最後に触った備品が選ばれる（枠が付く）</td>
            <td className="kb">
              {k('Tab')} で切替、{k('Esc')} で解除
            </td>
          </tr>
          <tr>
            <th>確定オープンを使った</th>
            <td>置き場の下の ○ をタップ</td>
            <td className="kb">—</td>
          </tr>
          <tr>
            <th>元に戻す</th>
            <td>上の戻る・やり直しボタン</td>
            <td className="kb">
              {k('Ctrl+Z')}、やり直しは {k('Ctrl+Shift+Z')}（Mac は Ctrl の代わりに ⌘）
            </td>
          </tr>
        </tbody>
      </table>
      <p className="help-note kb">
        マウスでドラッグしている間も、{k('R', 'Space', '↑↓')} で回転、{k('←→')} か {k('1', '2', '3')}{' '}
        で備品の種類を変更、{k('Esc')} か右クリックで取り消しができます。
      </p>

      <h3 className="help-h">確定オープンのおすすめの使い方</h3>
      <p>確定オープンは 1 回のコストが安くなるのではなく、「その 1 回は必ず当たる」だけです。なので、<b>外れやすい場面で使うほど得</b>になります。</p>
      <p>序盤は盤面が備品で埋まっていて、確率の高いマスを開ければたいてい当たります。終盤は残りの備品が少なく、外れやすくなります。そこで、</p>
      <ol className="help-steps">
        <li>確定オープンはため込み、普段は確率が最も高いマスを開ける</li>
        <li>
          <b>残りの回数が、未発見の備品の数以上になったらまとめて使う</b>（欄が強調されます）。残りの備品は空振りなしで全部見つかります
        </li>
      </ol>
      <p className="help-note">
        シミュレーションでは、この使い方が「たまったらすぐ使う」「最高確率が一定以下なら使う」より、平均で少ないめくり回数になりました。100% のマスがあれば、先にそこを開けても結果は同じです。
      </p>
    </details>
  );
}

/** マウスでドラッグ中だけ出す、操作の早見表（画面下中央） */
function DragKeyHint(props: { canRotate: boolean }) {
  return (
    <div className="drag-hint" aria-hidden="true">
      <div className={props.canRotate ? '' : 'disabled'}>
        <span className="drag-hint-label">回転</span>
        <span className="drag-hint-keys">
          <kbd>R</kbd>
          <kbd>Space</kbd>
          <kbd>↑↓</kbd>
        </span>
      </div>
      <div>
        <span className="drag-hint-label">種類変更</span>
        <span className="drag-hint-keys">
          <kbd>←→</kbd>
          <kbd>1</kbd>
          <kbd>2</kbd>
          <kbd>3</kbd>
        </span>
      </div>
      <div>
        <span className="drag-hint-label">取消</span>
        <span className="drag-hint-keys">
          <kbd>Esc</kbd>
          <kbd>右クリック</kbd>
        </span>
      </div>
    </div>
  );
}

/** 確定オープンの欄。空振りごとに ○ が増え、使ったらタップしてチェックする */
function GuaranteedBar(props: {
  enabled: boolean;
  onEnabledChange: (v: boolean) => void;
  misses: number;
  used: number;
  left: number;
  undiscovered: number;
  useNow: boolean;
  onToggle: (i: number) => void;
}) {
  const { enabled, misses, used, left, undiscovered, useNow } = props;
  return (
    <div className={`guaranteed ${enabled ? '' : 'off'} ${useNow ? 'use-now' : ''}`}>
      <div className="g-row">
        <label className="g-switch">
          <input type="checkbox" checked={enabled} onChange={(e) => props.onEnabledChange(e.target.checked)} />
          確定オープン
        </label>
        {enabled && (
          <>
            <span className="g-left">
              残り<b>{left}</b>
            </span>
            <div className="g-marks">
              {misses === 0 && <span className="g-empty">空振りすると ○ が増えます</span>}
              {Array.from({ length: misses }, (_, i) => {
                const done = i < used;
                return (
                  <button
                    key={i}
                    type="button"
                    className={`g-mark ${done ? 'done' : ''}`}
                    aria-pressed={done}
                    aria-label={`確定オープン ${i + 1} 回目: ${done ? '使用済み' : '未使用'}`}
                    title={done ? '使用済み（タップで取り消し）' : 'ゲームで使ったらタップ'}
                    onClick={(e) => {
                      props.onToggle(i);
                      if (e.detail > 0) e.currentTarget.blur();
                    }}
                  >
                    {done && (
                      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                        <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
      {enabled && left > 0 && undiscovered > 0 && (
        <p className="g-hint">
          {useNow
            ? `今が使いどき：未発見の備品${undiscovered}個を全部見つけられます`
            : `ため込み中：残りが未発見の備品数（${undiscovered}）に届いたら使う`}
        </p>
      )}
    </div>
  );
}

function ConfirmDialog(props: {
  title: string;
  message: string;
  note?: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => okRef.current?.focus(), []);
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && props.onCancel()}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-title">
        <h2 id="modal-title">{props.title}</h2>
        <p>{props.message}</p>
        {props.note && <p className="modal-note">{props.note}</p>}
        <div className="modal-actions">
          <button type="button" onClick={props.onCancel}>
            キャンセル
          </button>
          <button type="button" className="primary" ref={okRef} onClick={props.onConfirm}>
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** 元に戻す／やり直すのアイコン（文字の矢印は iOS で絵文字風・別フォントになるので SVG で描く） */
function UndoIcon({ flip = false }: { flip?: boolean }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      aria-hidden="true"
      style={flip ? { transform: 'scaleX(-1)' } : undefined}
    >
      <path
        d="M9 14 4 9l5-5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** フッターに出す、備品データの出どころ（ビルド時に取り込んだ本家のコミット） */
function DataSourceNote() {
  const c = dataCommit;
  if (!c) return <span className="commit">備品データ：本家（ビルド時点）</span>;
  const when = new Date(c.date).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tokyo',
  });
  return (
    <span className="commit">
      備品データ：本家{' '}
      <a
        className="sha"
        href={`https://github.com/terry-u16/schale-inventory-management/commit/${c.sha}`}
        target="_blank"
        rel="noreferrer"
      >
        {c.sha.slice(0, 7)}
      </a>
      （{when} 更新）
    </span>
  );
}
