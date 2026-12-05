/**
 * 本家の更新を見張る Cloudflare Worker。
 *
 * 15 分ごとに GitHub の「Sync fork」と同じ API（merge-upstream）を呼び、本家に新しいコミットが
 * あればフォークの main に取り込む。取り込むとフォークに push されたことになり、
 * GitHub Actions（drag-place-pages.yml）がビルドして公開する。新しいコミットが無ければ何も起きない。
 *
 * 必要なシークレット: GITHUB_TOKEN（このフォークだけを対象にした fine-grained トークン。
 * 権限は Contents と Workflows の Read and write。本家がワークフローのファイルを変えた回も取り込むため）
 */
interface Env {
  FORK: string;
  GITHUB_TOKEN: string;
}

export async function syncFork(env: Env): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${env.FORK}/merge-upstream`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'schale-drag-place-watcher', // GitHub API は User-Agent が必須
    },
    body: JSON.stringify({ branch: 'main' }),
  });
  const body = await res.text();
  // 取り込めない（競合など）ときは記録だけして、次回また試す
  if (!res.ok) throw new Error(`merge-upstream ${res.status}: ${body}`);
  const { merge_type, message } = JSON.parse(body) as { merge_type: string; message: string };
  return `${merge_type}: ${message}`;
}

export default {
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(syncFork(env).then((r) => console.log(r)));
  },
};
