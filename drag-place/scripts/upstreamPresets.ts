/**
 * 本家のプリセットをビルド時に読み取り、同梱データ（virtual:upstream-data）として埋め込む Vite プラグイン。
 * 本家のファイルは読み取るだけで変更しない。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Plugin } from 'vite';
import {
  LABELS_PATH,
  MAIN_AREA_PATH,
  type UpstreamCommit,
  type UpstreamData,
  extractPresets,
  parseLabels,
} from '../src/upstreamParse';

/** データのファイルを最後に変えた本家のコミット（git の履歴が取れなければ undefined） */
function dataCommit(upstreamDir: string): UpstreamCommit | undefined {
  try {
    // 履歴が途中までの clone では、途中の境目のコミットが返って本家に無いコミットを指しうるので使わない
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: upstreamDir,
      encoding: 'utf8',
    }).trim();
    if (shallow !== 'false') return undefined;
    const out = execFileSync(
      'git',
      ['log', '-1', '--format=%H%n%cI', '--', MAIN_AREA_PATH, LABELS_PATH],
      { cwd: upstreamDir, encoding: 'utf8' },
    ).trim();
    const [sha, date] = out.split('\n');
    return sha && date ? { sha, date } : undefined;
  } catch {
    return undefined;
  }
}

export function loadUpstreamData(upstreamDir: string): UpstreamData {
  const mainArea = fs.readFileSync(path.join(upstreamDir, MAIN_AREA_PATH), 'utf8');
  let labels: string[] = [];
  try {
    labels = parseLabels(fs.readFileSync(path.join(upstreamDir, LABELS_PATH), 'utf8'));
  } catch {
    // ラベルが取れなくても番号で代用する
  }
  return { presets: extractPresets(mainArea, labels), commit: dataCommit(upstreamDir) };
}

const VIRTUAL_ID = 'virtual:upstream-data';
const RESOLVED_ID = '\0' + VIRTUAL_ID;

export function upstreamDataPlugin(upstreamDir: string): Plugin {
  return {
    name: 'upstream-data',
    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      this.addWatchFile(path.join(upstreamDir, MAIN_AREA_PATH));
      return `export default ${JSON.stringify(loadUpstreamData(upstreamDir))};`;
    },
  };
}
