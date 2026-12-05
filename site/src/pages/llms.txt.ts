// AI エージェント向けの案内（https://llmstxt.org/ の形式）。ノートの一覧と、フィードバック API の使い方を載せる。
import type { APIRoute } from 'astro';
import { apiUsage } from '../lib/feedback-usage.ts';
import { getNotes, noteHref } from '../lib/notes';

export const GET: APIRoute = async ({ site }) => {
  if (!site) throw new Error('astro.config.mjs の site が未設定');
  const notes = await getNotes();
  const text = [
    '# lab-research-notes',
    '',
    '> 調査で分かったこと（手法・根拠・適用条件・判断基準）を一般化して残したノート。各ノートは「結論・根拠・適用条件・未確認・出典」の順に書いてある。',
    '',
    '## ノート',
    '',
    ...notes.map((n) => `- [${n.data.title}](${new URL(noteHref(n.id), site)}): ${n.data.question}`),
    '',
    apiUsage(site.origin),
    '',
  ].join('\n');
  return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
};
