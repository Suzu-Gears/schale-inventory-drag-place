// 盤面・備品のモデルと幾何ユーティリティ（UI に依存しない純粋関数）

export const ROWS = 5;
export const COLS = 9;
export const CELLS = ROWS * COLS;

export interface ItemDef {
  width: number;
  height: number;
  count: number;
  name?: string;
}

/** 盤上に置いた備品。row/col は上流と同じく 1 始まり。rotated は縦横入れ替え。 */
export interface Placement {
  id: string;
  type: number; // 0, 1, 2
  row: number;
  col: number;
  rotated: boolean;
}

export interface BoardState {
  defs: ItemDef[];
  placements: Placement[];
  /** 手動で開けたマス。備品が載っているマスは自動的に「開いている」扱い */
  manualOpen: boolean[];
}

export const dims = (def: ItemDef, rotated: boolean) =>
  rotated ? { h: def.width, w: def.height } : { h: def.height, w: def.width };

export const placementDims = (defs: ItemDef[], p: Pick<Placement, 'type' | 'rotated'>) =>
  dims(defs[p.type], p.rotated);

export const isSquare = (def: ItemDef) => def.width === def.height;

export const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export const inBounds = (row: number, col: number, h: number, w: number) =>
  row >= 1 && col >= 1 && row + h - 1 <= ROWS && col + w - 1 <= COLS;

export const clampPos = (row: number, col: number, h: number, w: number) => ({
  row: clamp(row, 1, ROWS - h + 1),
  col: clamp(col, 1, COLS - w + 1),
});

/** 各マスを覆っている placement の id（なければ null） */
export function occupancy(defs: ItemDef[], placements: Placement[], exceptId?: string) {
  const occ: (string | null)[] = Array(CELLS).fill(null);
  for (const p of placements) {
    if (p.id === exceptId) continue;
    const { h, w } = placementDims(defs, p);
    for (let r = p.row; r < p.row + h; r++)
      for (let c = p.col; c < p.col + w; c++)
        if (r >= 1 && r <= ROWS && c >= 1 && c <= COLS) occ[(r - 1) * COLS + (c - 1)] = p.id;
  }
  return occ;
}

export function fits(
  defs: ItemDef[],
  placements: Placement[],
  cand: Omit<Placement, 'id'> & { id?: string },
) {
  const { h, w } = placementDims(defs, cand);
  if (!inBounds(cand.row, cand.col, h, w)) return false;
  const occ = occupancy(defs, placements, cand.id);
  for (let r = cand.row; r < cand.row + h; r++)
    for (let c = cand.col; c < cand.col + w; c++)
      if (occ[(r - 1) * COLS + (c - 1)] !== null) return false;
  return true;
}

/**
 * 回転（縦横入れ替え）。ピボットのマス (pr, pc) を覆ったまま転置するので、
 * 同じマスを2回タップすると元に戻る。はみ出す・重なる場合は、ピボットを覆う範囲で
 * 置ける位置を近い順に探す。置けなければ null。
 */
export function rotateAt(
  defs: ItemDef[],
  placements: Placement[],
  p: Placement,
  pr: number,
  pc: number,
): Placement | null {
  const def = defs[p.type];
  if (isSquare(def)) return null;
  const rotated = !p.rotated;
  const { h, w } = dims(def, rotated);
  const dr = pr - p.row;
  const dc = pc - p.col;
  // 転置: (dr, dc) -> (dc, dr)
  const ideal = { row: pr - dc, col: pc - dr };
  const cands: { row: number; col: number; d: number }[] = [];
  for (let row = pr - h + 1; row <= pr; row++)
    for (let col = pc - w + 1; col <= pc; col++)
      cands.push({ row, col, d: Math.abs(row - ideal.row) + Math.abs(col - ideal.col) });
  cands.sort((a, b) => a.d - b.d);
  for (const c of cands) {
    const next = { ...p, rotated, row: c.row, col: c.col };
    if (fits(defs, placements, next)) return next;
  }
  return null;
}

/** 空いている最初の位置（左上から）。向きは preferRotated を優先。 */
export function findFreeSpot(
  defs: ItemDef[],
  placements: Placement[],
  type: number,
  preferRotated: boolean,
): Omit<Placement, 'id'> | null {
  const orientations = isSquare(defs[type]) ? [false] : [preferRotated, !preferRotated];
  for (const rotated of orientations)
    for (let row = 1; row <= ROWS; row++)
      for (let col = 1; col <= COLS; col++) {
        const cand = { type, row, col, rotated };
        if (fits(defs, placements, cand)) return cand;
      }
  return null;
}

/** その向きで盤面のどこかに置けるか（はみ出さず、他の備品と重ならない位置があるか） */
export function canPlaceSomewhere(defs: ItemDef[], placements: Placement[], type: number, rotated: boolean) {
  for (let row = 1; row <= ROWS; row++)
    for (let col = 1; col <= COLS; col++) if (fits(defs, placements, { type, row, col, rotated })) return true;
  return false;
}

/** 実際に「開いている」マス = 手動で開けたマス ∪ 備品が載っているマス */
export function effectiveOpen(state: BoardState) {
  const occ = occupancy(state.defs, state.placements);
  return state.manualOpen.map((o, i) => o || occ[i] !== null);
}

/** サイズ・個数変更後に、はみ出し・超過・重なりを取り除く */
export function normalizePlacements(defs: ItemDef[], placements: Placement[]) {
  const kept: Placement[] = [];
  const counts = defs.map(() => 0);
  for (const p of placements) {
    if (counts[p.type] >= defs[p.type].count) continue;
    const { h, w } = placementDims(defs, p);
    const pos = clampPos(p.row, p.col, h, w);
    const next = { ...p, ...pos };
    if (!fits(defs, kept, next)) continue;
    kept.push(next);
    counts[p.type]++;
  }
  return kept;
}

/** 上流ソルバーの入力形式に変換 */
export function toSolverInput(state: BoardState) {
  return {
    item_and_placement: state.defs.map((d, i) => {
      const item = { width: d.width, height: d.height, index: i + 1 };
      return {
        item: { item, count: d.count },
        placements: state.placements
          .filter((p) => p.type === i)
          .map((p) => ({ item, rotated: p.rotated, row: p.row, col: p.col, id: p.id })),
      };
    }),
    open_map: effectiveOpen(state),
  };
}

export const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
