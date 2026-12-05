/**
 * 本家の MainArea.tsx から周回ごとの備品プリセット（predefinedItems）を読み取る。
 * ビルド時に使う。本家のコードを実行（eval）せず、文字列の変換と JSON.parse だけで読む。
 */

export interface PresetItem {
  width: number;
  height: number;
  /** null は数量不明（本家の仕様） */
  count: number | null;
  /** 備品名（本家のソースコメントから取得。取れなければ undefined） */
  name?: string;
}

export interface Preset {
  label: string;
  items: PresetItem[];
}

/** データの元になった本家のコミット */
export interface UpstreamCommit {
  sha: string;
  /** コミットの時刻（ISO 8601） */
  date: string;
}

export interface UpstreamData {
  presets: Preset[];
  commit?: UpstreamCommit;
}

export const MAIN_AREA_PATH = 'src/components/MainArea.tsx';
export const LABELS_PATH = 'public/locales/ja/ControlPane.json';

const findMatchingBracket = (src: string, open: number): number => {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error('unbalanced brackets in predefinedItems');
};

interface RawItem {
  item: { width?: number; height?: number; index: number; __key?: string };
  count: number | null;
}

export function extractPresets(mainAreaSrc: string, labels: string[]): Preset[] {
  // 過去イベントの定義はブロックコメントでまとめて無効化されているので取り除く
  const src = mainAreaSrc.replace(/\/\*[\s\S]*?\*\//g, '');

  // 備品の定数: const brooch = { width: 3, height: 1 } as const; // ブローチ
  const itemDefs = new Map<string, { width: number; height: number; name?: string }>();
  const itemRe =
    /const\s+(\w+)\s*=\s*\{\s*width:\s*(\d+)\s*,\s*height:\s*(\d+)\s*,?\s*\}\s*(?:as\s+const)?\s*;[ \t]*(?:\/\/[ \t]*([^\n]*))?/g;
  for (const m of src.matchAll(itemRe)) {
    itemDefs.set(m[1], {
      width: Number(m[2]),
      height: Number(m[3]),
      name: m[4]?.trim() || undefined,
    });
  }

  const declIdx = src.search(/const\s+predefinedItems\b/);
  if (declIdx < 0) throw new Error('predefinedItems not found in MainArea.tsx');
  const open = src.indexOf('[', src.indexOf('=', declIdx));
  const arrText = src.slice(open, findMatchingBracket(src, open) + 1);

  // { item: { ...brooch, index: 1 }, count: 4 } を JSON に直して読む
  const json = arrText
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\bas\s+const\b/g, '')
    .replace(/\.\.\.(\w+)/g, (_, v: string) => `"__key": ${JSON.stringify(v)}`)
    .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
    .replace(/,(\s*[\]}])/g, '$1');
  const raw = JSON.parse(json) as RawItem[][];

  const presets = raw.map((preset, i) => {
    const items = [...preset]
      .sort((a, b) => a.item.index - b.item.index)
      .map(({ item, count }) => {
        const def = item.__key ? itemDefs.get(item.__key) : undefined;
        const width = item.width ?? def?.width;
        const height = item.height ?? def?.height;
        if (!width || !height) throw new Error(`unknown item in preset ${i}`);
        return { width, height, count, name: def?.name };
      });
    if (items.length !== 3) throw new Error(`preset ${i} does not have 3 items`);
    return { label: labels[i] ?? `プリセット${i + 1}`, items };
  });
  if (presets.length === 0) throw new Error('no presets');
  return presets;
}

export function parseLabels(json: string): string[] {
  const cp = JSON.parse(json) as { predefined_choice_select?: unknown };
  const v = cp.predefined_choice_select;
  return Array.isArray(v) ? v.map(String) : [];
}
