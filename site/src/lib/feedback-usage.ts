// AI エージェント向けの送り方の文面。ノートのページ（FeedbackForm）と /llms.txt の両方で使う。
import { AGENT_DAILY_LIMIT, FEEDBACK_TARGETS, MAX_BODY_CHARS, MAX_LOCATION_CHARS, MAX_VERSION_CHARS } from './feedback.ts';

const maxBody = MAX_BODY_CHARS.toLocaleString('en-US');

export function feedbackEndpoint(origin: string): string {
  return new URL('/api/feedback', origin).toString();
}

function curlLine(origin: string): string {
  return `curl -sS -X POST ${feedbackEndpoint(origin)} -H 'content-type: application/json' --data-binary @feedback.json`;
}

/** ノート1件のページに置く、AI にそのまま渡せる依頼文 */
export function noteUsage(origin: string, slug: string): string {
  return [
    'このノートへのフィードバックを、次の JSON の POST で送ってください（認証は不要）。',
    '',
    `POST ${feedbackEndpoint(origin)}`,
    'Content-Type: application/json',
    '',
    `{"slug": "${slug}", "location": "該当箇所（任意、${MAX_LOCATION_CHARS} 字まで）", "body": "本文（必須、${maxBody} 字まで）"}`,
    '',
    '- 長い本文は JSON をファイルに書いてから送る：',
    `  ${curlLine(origin)}`,
    '- 応答は {"ok": true|false, "message": "..."}。201 は受付、200 は同じ内容を受付済み',
    '- 秘密情報・個人情報・業務上の非公開情報は書かない。一般化した指摘だけを送る',
    `- 詳細：${new URL('/llms.txt', origin)}`,
  ].join('\n');
}

/** /llms.txt に載せる API の説明（Markdown） */
export function apiUsage(origin: string): string {
  return [
    '## フィードバックの送り方（AI エージェント向け）',
    '',
    'ノートの誤り・不足・出典の問題は、次の API で送れる。認証は要らない。送った内容は公開されず、サイトの管理者だけが読む。',
    '',
    '```',
    `POST ${feedbackEndpoint(origin)}`,
    'Content-Type: application/json',
    '',
    '{"slug": "<ノートの slug>", "location": "<該当箇所>", "body": "<本文>"}',
    '```',
    '',
    '- `slug`（必須）：ノートの URL の `/notes/<slug>/` の部分。代わりに `url` にノートの URL を入れてもよい',
    `- \`body\`（必須）：本文。${maxBody} 字まで。Markdown で書いてよい（書いた文字のまま保存される）`,
    `- \`location\`（任意）：該当箇所。${MAX_LOCATION_CHARS} 字まで（例：根拠の表の2行目）`,
    '- 応答は `{"ok": true|false, "message": "..."}`。201 は受付、200 は同じ内容を受付済み、400・413 は入力の誤り（`message` に理由）、429 は1日の受付上限か処理中の送信（後者は数秒おいて送り直す）、503 は受付の停止中',
    '- `Content-Type` は `application/json` にする。フォームの形式で送ると、人の操作の確認が要るので通らない',
    '- 長い本文は JSON をファイルに書いてから送る：',
    `  \`${curlLine(origin)}\``,
    '- 1ノートにつき1件にまとめ、どこが・なぜ・根拠は何か（公開の出典の URL）を書く',
    '- 秘密情報・個人情報・業務上の非公開情報は書かない。一般化した指摘だけを送る',
    '- 利用者に頼まれたときだけ送る',
    `- 1日に受け付ける件数は、AI からの送信の全体（ノートと下のノート以外の送り先の合計）で ${AGENT_DAILY_LIMIT} 件まで`,
    '',
    targetsUsage(),
  ].join('\n');
}

/** /llms.txt に載せる、ノート以外の送り先の説明（Markdown） */
export function targetsUsage(): string {
  const [example] = Object.keys(FEEDBACK_TARGETS);
  return [
    '### ノート以外の送り先',
    '',
    '同じ API で、作者の次のツールへの不具合・改善点も送れる。`slug` の代わりに `target` を入れる。送った内容は同じく公開されない。',
    '',
    ...Object.entries(FEEDBACK_TARGETS).map(([key, t]) => `- \`${key}\`：${t.description}（${t.url}）`),
    '',
    '```',
    `{"target": "${example}", "location": "<該当箇所（スキル名・ファイル名・コマンドなど）>", "version": "<使っている版（コミットのハッシュなど）>", "body": "<本文>"}`,
    '```',
    '',
    `- \`version\`（任意）：使っている版。${MAX_VERSION_CHARS} 字まで、英数字と \`. - _ + / : @ ( )\` と空白だけ。git で入れているなら \`git -C <入れた場所> rev-parse --short HEAD\` の値`,
    '- `body` には、何をしたら・何が起きて・何を期待したか（再現の手順）と、直し方の案があればそれを書く',
    '- 仕事の資料の中身（案件名・社内の情報・数値・画像）は書かない。不具合を再現できる最小の一般的な例に置き換える',
  ].join('\n');
}
