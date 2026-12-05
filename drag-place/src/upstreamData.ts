/**
 * 周回ごとの備品データ。ビルド時に本家から取り込んだもの（scripts/upstreamPresets.ts）を使う。
 * 本家が更新されると Cloudflare Workers の見張り（watcher/）がフォークに取り込み、
 * GitHub Actions がビルドし直すので、ページを開いたときに本家へ問い合わせることはない。
 */
import bundled from 'virtual:upstream-data';

export const presets = bundled.presets;
/** データの元になった本家のコミット（ビルド時に git の履歴が取れなければ undefined） */
export const dataCommit = bundled.commit;

export const presetSig = () => JSON.stringify(presets.map((p) => p.items));
