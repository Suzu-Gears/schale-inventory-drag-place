// 上流と同じ配色（MUI の red / yellow / lightBlue 系）

export const ITEM_COLORS = [
  { light: '#e57373', main: '#ef5350', dark: '#c62828' }, // red
  { light: '#fff176', main: '#ffee58', dark: '#f9a825' }, // yellow
  { light: '#4fc3f7', main: '#29b6f6', dark: '#0277bd' }, // lightBlue
];

// 確率表示の対象（ビットマスク）ごとの色。上流 Cover.tsx と同じ
const PROB_PALETTE = [
  '#90a4ae', // blueGrey[300]
  '#e57373', // red
  '#fff176', // yellow
  '#ffb74d', // orange
  '#4fc3f7', // lightBlue
  '#ba68c8', // purple
  '#aed581', // lightGreen
  '#f889da',
];
const PROB_PALETTE_DARK = [
  '#455a64',
  '#d32f2f',
  '#fbc02d',
  '#f57c00',
  '#0288d1',
  '#7b1fa2',
  '#689f38',
  '#d1029a',
];

export const probColor = (flag: number, value: number) => {
  if (flag === 0) return '#cfd8dc';
  const base = PROB_PALETTE[flag];
  let s = '#';
  for (let i = 0; i < 3; i++) {
    const v = parseInt(base.substring(1 + i * 2, 3 + i * 2), 16);
    s += Math.floor(v * value + 255 * (1 - value))
      .toString(16)
      .padStart(2, '0');
  }
  return s;
};

export const probBorder = (flag: number) => PROB_PALETTE_DARK[flag];
