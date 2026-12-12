import type { APIRoute } from 'astro';
import {
  FEEDBACK_AGENT_DISABLED,
  FEEDBACK_INBOX_REPO,
  GITHUB_APP_ID,
  GITHUB_APP_INSTALLATION_ID,
  GITHUB_APP_PRIVATE_KEY,
  TURNSTILE_SECRET_KEY,
} from 'astro:env/server';
import noteSlugs from 'virtual:note-slugs';
import { createAgentGate, handleFeedback } from '../../lib/feedback.ts';

export const prerender = false;

// 本番の関数では content collection を読まない。slug 一覧はビルド時に埋め込んだ定数
const slugs: ReadonlySet<string> = new Set(noteSlugs);
// 関数インスタンスが生きているあいだ、JSON のエンドポイントの処理中・上限・受付済みを覚える
const agentGate = createAgentGate();

// フォーム（Turnstile あり）と JSON（AI エージェント用、認証なし）の両方をここで受ける。
// Astro の security.checkOrigin は、他サイトからのフォームの POST（Origin が違うもの）を 403 にする。
// Origin を付けない curl などはその対象外で、JSON も対象外なので、AI エージェントからそのまま届く。
// ブラウザが他サイトから JSON を送るにはプリフライトが要り、CORS を許していないので通らない。
export const POST: APIRoute = async ({ request, site }) =>
  handleFeedback(request, {
    env: {
      TURNSTILE_SECRET_KEY,
      GITHUB_APP_ID,
      GITHUB_APP_INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY,
      FEEDBACK_INBOX_REPO,
      FEEDBACK_AGENT_DISABLED,
    },
    slugs,
    siteUrl: (site ?? new URL(request.url)).origin,
    agentGate,
  });
