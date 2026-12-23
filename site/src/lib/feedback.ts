// /api/feedback の本体。Astro に依存させず、node --test から直接呼べるようにしている。
//
// 送り方は2つ。
// - フォーム（multipart / urlencoded）：Turnstile で人の操作を確認する。送り先はノートだけ
// - JSON（content-type: application/json）：AI エージェント用。認証も Turnstile もなく、
//   1日の上限をフォームと別に数えることで、ここへの大量送信がフォームを止めないようにする。
//   送り先はノートと、FEEDBACK_TARGETS に挙げたノート以外のもの（tool-docs など）
import { createHash, createSign } from 'node:crypto';

// GitHub の Issue 本文の上限（65,536 字）に、見出しとコードブロックの分を残して収まる値
export const MAX_BODY_CHARS = 30000;
export const MAX_LOCATION_CHARS = 200;
export const MAX_VERSION_CHARS = 100;
/** フォーム経由の1日（JST）の上限 */
export const DAILY_LIMIT = 50;
/** JSON 経由の1日（JST）の上限。フォームの上限とは別に数える */
export const AGENT_DAILY_LIMIT = 20;
/** JSON の受信サイズの上限。本文が全部 \uXXXX で書かれていても MAX_BODY_CHARS まで入る */
export const MAX_JSON_BYTES = 512 * 1024;
export const FEEDBACK_LABEL = 'feedback';
export const UNAVAILABLE_MESSAGE = '現在送信できません';
export const AGENT_DISABLED_MESSAGE = 'JSON での送信は現在受け付けていません';
const DAILY_LIMIT_MESSAGE = '本日の受付上限に達しました。明日以降にお試しください';
const ACCEPTED_MESSAGE = '送信しました（受付済み）';

export type Via = 'form' | 'agent';

export interface FeedbackTarget {
  /** 送り先の説明（/llms.txt に載せる） */
  description: string;
  /** 送り先の公開 URL。Issue に載せ、JSON の url がこれで始まればこの送り先とみなす */
  url: string;
  /** 改名前の名前なら、いまの名前。古い版からの送信を受けるためだけに残し、送り方の説明（/llms.txt）とエラー文には出さない */
  renamedTo?: string;
}

/**
 * ノート以外の送り先。キーが JSON の target の値で、Issue のタイトル（[feedback] <キー>）と、
 * 受信箱のラベル（キーと同名。受信箱に先に作っておく）にも使う。ノートの slug は日付で始まるので重ならない
 */
export const FEEDBACK_TARGETS: Readonly<Record<string, FeedbackTarget>> = {
  'tool-docs': {
    description: '人に読んでもらう文書（スライド・設計書・解説動画・PR Description）を作る環境と Claude Code のスキル（slides・design-doc・explainer・doc-rules など）',
    url: 'https://github.com/spin-glass/tool-docs',
  },
  // 2026-12-23 に tool-docs へ改名。古い版の送信スクリプトはこの名前で送ってくる。題とラベルも送り手の申告のまま残す
  'tool-slides': {
    description: 'tool-docs の改名前の名前',
    url: 'https://github.com/spin-glass/tool-slides',
    renamedTo: 'tool-docs',
  },
};

/** いまの名前の送り先だけ（送り方の説明とエラー文に載せるもの） */
export const CURRENT_TARGETS: readonly (readonly [string, FeedbackTarget])[] = Object.entries(FEEDBACK_TARGETS).filter(([, t]) => !t.renamedTo);

// 版は Issue に1行で載せるので、コミットのハッシュ・タグ・日付などに使う文字だけを許す（バッククォートや改行を入れさせない）
const VERSION_RE = /^[\w.\-+/:@() ]+$/;

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const GITHUB_API = 'https://api.github.com';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export interface FeedbackEnv {
  TURNSTILE_SECRET_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  FEEDBACK_INBOX_REPO?: string;
  /** 1 / true のとき JSON のエンドポイントだけを止める */
  FEEDBACK_AGENT_DISABLED?: string;
}

export interface FeedbackDeps {
  env: FeedbackEnv;
  /** 存在するノートの slug */
  slugs: ReadonlySet<string>;
  /** ノート URL の起点（例 https://notes.spin-glass.dev） */
  siteUrl: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** JSON のエンドポイントの、関数インスタンス内の記憶（createAgentGate）。なければ毎回 GitHub に問い合わせる */
  agentGate?: AgentGate;
}

/**
 * JSON のエンドポイントは認証がないので、連続して送られても GitHub API を使い切らないよう、関数インスタンス内で次を覚える。
 * - 処理中は次の送信を断る。同時に届いた送信が、互いの作成前の一覧を見て上限を越えるのを防ぐ
 * - 上限に達した日と受付済みの送信 ID を覚え、その日のうちは GitHub に問い合わせずに返す
 * インスタンスをまたいでは共有しない。上限そのものは、これまでどおり受信箱の一覧で数える
 */
export interface AgentGate {
  busy: boolean;
  /** 記憶の対象の日（JST 0時の UTC ミリ秒）。日が変わったら記憶を捨てる */
  day: number;
  full: boolean;
  accepted: Set<string>;
}

export function createAgentGate(): AgentGate {
  return { busy: false, day: 0, full: false, accepted: new Set() };
}

interface Config {
  appId: string;
  installationId: string;
  privateKey: string;
  owner: string;
  repo: string;
}

function json(status: number, ok: boolean, message: string): Response {
  return new Response(JSON.stringify({ ok, message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function readConfig(env: FeedbackEnv): Config | null {
  const appId = env.GITHUB_APP_ID?.trim();
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
  // Vercel の環境変数に1行で入れた場合の \n を改行に戻す
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
  const inbox = env.FEEDBACK_INBOX_REPO?.trim();
  if (!appId || !installationId || !privateKey || !inbox || !REPO_RE.test(inbox)) return null;
  const [owner, repo] = inbox.split('/');
  return { appId, installationId, privateKey, owner, repo };
}

function isOn(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? '');
}

function field(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
}

function charLength(s: string): number {
  return [...s].length;
}

/** 受信日時の表示（JST） */
export function formatJst(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().replace('T', ' ').slice(0, 19) + ' JST';
}

/** 当日（JST）0時の UTC 時刻 */
export function startOfJstDay(d: Date): Date {
  const jst = new Date(d.getTime() + JST_OFFSET_MS);
  jst.setUTCHours(0, 0, 0, 0);
  return new Date(jst.getTime() - JST_OFFSET_MS);
}

/** 利用者の文字列をコードブロックに入れる。@メンションや画像・リンクを展開させないため */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

export function submissionMarker(id: string): string {
  return `<!-- feedback-submission-id: ${id} -->`;
}

const AGENT_MARKER = '<!-- feedback-via: agent -->';
// 送信 ID と経路の目印は Issue 本文の末尾に置く。利用者の文字列はコードブロックの中にしか入らないので、
// 末尾だけを読めば、本文に同じ文字列を書かれても取り違えない
const TRAILER_RE = /<!-- feedback-submission-id: ([0-9a-f-]{36}) -->(\r?\n<!-- feedback-via: agent -->)?\s*$/;

/** Issue 本文の末尾から送信 ID と経路を読む。目印がなければ null */
export function readTrailer(issueBody: string | null | undefined): { id: string; via: Via } | null {
  const m = TRAILER_RE.exec(issueBody ?? '');
  return m ? { id: m[1], via: m[2] ? 'agent' : 'form' } : null;
}

/** JSON 経由の送信 ID。内容から決めるので、同じ内容の再送は同じ ID になる */
export function contentId(slug: string, location: string, body: string): string {
  const h = createHash('sha256').update(JSON.stringify([slug, location, body])).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function buildIssue(p: {
  slug: string;
  noteUrl: string;
  location: string;
  body: string;
  id: string;
  receivedAt: Date;
  via?: Via;
  /** ノート以外の送り先のキー。あれば slug と noteUrl の代わりに使う */
  target?: string;
  version?: string;
}) {
  const agent = p.via === 'agent';
  const target = p.target ? FEEDBACK_TARGETS[p.target] : undefined;
  if (p.target && !target) throw new Error(`unknown feedback target: ${p.target}`);
  return {
    title: `[feedback] ${p.target ?? p.slug}`,
    body: [
      target ? `- 対象: ${p.target}（${target.url}）` : `- ノート: ${p.noteUrl}`,
      `- 経路: ${agent ? 'AI（JSON）' : 'フォーム'}`,
      ...(p.version ? [`- 版: \`${p.version}\``] : []),
      `- 送信 ID: \`${p.id}\``,
      `- 受信日時: ${formatJst(p.receivedAt)}`,
      '',
      '### 該当箇所',
      '',
      p.location ? fenced(p.location) : '（指定なし）',
      '',
      '### 本文',
      '',
      fenced(p.body),
      '',
      submissionMarker(p.id),
      ...(agent ? [AGENT_MARKER] : []),
      '',
    ].join('\n'),
    labels: p.target ? [FEEDBACK_LABEL, p.target] : [FEEDBACK_LABEL],
  };
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** GitHub App の JWT（RS256）。iat は時計ずれに備えて60秒戻す */
export function createAppJwt(appId: string, privateKey: string, now: Date): string {
  const iat = Math.floor(now.getTime() / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

class UpstreamError extends Error {}

async function verifyTurnstile(f: typeof fetch, secret: string, token: string, id: string): Promise<boolean> {
  const res = await f(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret, response: token, idempotency_key: id }),
  });
  if (!res.ok) throw new UpstreamError(`turnstile ${res.status}`);
  const data = (await res.json()) as { success?: boolean };
  return data.success === true;
}

function ghHeaders(token: string): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'lab-research-notes-feedback',
  };
}

async function getInstallationToken(f: typeof fetch, c: Config, now: Date): Promise<string> {
  const jwt = createAppJwt(c.appId, c.privateKey, now);
  const res = await f(`${GITHUB_API}/app/installations/${encodeURIComponent(c.installationId)}/access_tokens`, {
    method: 'POST',
    headers: { ...ghHeaders(jwt), 'content-type': 'application/json' },
    // 受信箱リポジトリの Issues だけに絞ったトークンを取る
    body: JSON.stringify({ repositories: [c.repo], permissions: { issues: 'write' } }),
  });
  if (!res.ok) throw new UpstreamError(`installation token ${res.status}`);
  const data = (await res.json()) as { token?: string };
  if (!data.token) throw new UpstreamError('installation token missing');
  return data.token;
}

interface GhIssue {
  body?: string | null;
  created_at: string;
  pull_request?: unknown;
}

/**
 * 前日 0 時（JST）以降に更新された feedback Issue を取る。
 * 検索 API は索引の反映が遅れるので、即時に整合する一覧 API を使う。
 */
async function listRecentFeedback(f: typeof fetch, token: string, c: Config, since: Date): Promise<GhIssue[]> {
  const out: GhIssue[] = [];
  for (let page = 1; page <= 5; page++) {
    const q = new URLSearchParams({
      labels: FEEDBACK_LABEL,
      state: 'all',
      since: since.toISOString(),
      per_page: '100',
      page: String(page),
    });
    const res = await f(`${GITHUB_API}/repos/${c.owner}/${c.repo}/issues?${q}`, { headers: ghHeaders(token) });
    if (!res.ok) throw new UpstreamError(`list issues ${res.status}`);
    const items = (await res.json()) as GhIssue[];
    out.push(...items.filter((i) => !i.pull_request));
    if (items.length < 100) break;
  }
  return out;
}

async function createIssue(f: typeof fetch, token: string, c: Config, issue: ReturnType<typeof buildIssue>): Promise<void> {
  const res = await f(`${GITHUB_API}/repos/${c.owner}/${c.repo}/issues`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify(issue),
  });
  if (!res.ok) throw new UpstreamError(`create issue ${res.status}`);
}

interface Submission {
  via: Via;
  /** ノートの slug、またはノート以外の送り先のキー */
  slug: string;
  target?: string;
  version?: string;
  id: string;
  body: string;
  location: string;
}

/** 本文・該当箇所の検査（フォームと JSON の両方で共通）。通らなければ Response を返す */
function checkContent(rawBody: string, rawLocation: string): Response | { body: string; location: string } {
  const body = rawBody.replace(/\r\n?/g, '\n').trim();
  if (!body) return json(400, false, '本文を入力してください');
  if (charLength(body) > MAX_BODY_CHARS) return json(413, false, `本文は ${MAX_BODY_CHARS.toLocaleString('en-US')} 字以内にしてください`);

  const location = rawLocation.replace(/\s+/g, ' ').trim();
  if (charLength(location) > MAX_LOCATION_CHARS) return json(400, false, `該当箇所は ${MAX_LOCATION_CHARS} 字以内にしてください`);

  return { body, location };
}

/** 重複と上限を確認して Issue を作る */
async function accept(f: typeof fetch, config: Config, deps: FeedbackDeps, now: Date, s: Submission): Promise<Response> {
  const token = await getInstallationToken(f, config, now);
  const dayStart = startOfJstDay(now);
  const recent = await listRecentFeedback(f, token, config, new Date(dayStart.getTime() - 24 * 60 * 60 * 1000));
  const trailers = recent.map((i) => ({ created: new Date(i.created_at).getTime(), trailer: readTrailer(i.body) }));

  // 同じ送信 ID の再送は作成せず成功として返す
  if (trailers.some((t) => t.trailer?.id === s.id)) return json(200, true, ACCEPTED_MESSAGE);

  // 目印のない Issue（手で作ったものなど）はフォーム側に数える
  const today = trailers.filter((t) => t.created >= dayStart.getTime() && (t.trailer?.via ?? 'form') === s.via).length;
  if (today >= (s.via === 'agent' ? AGENT_DAILY_LIMIT : DAILY_LIMIT)) {
    return json(429, false, DAILY_LIMIT_MESSAGE);
  }

  const noteUrl = s.target ? FEEDBACK_TARGETS[s.target].url : new URL(`/notes/${s.slug}/`, deps.siteUrl).toString();
  await createIssue(f, token, config, buildIssue({ ...s, noteUrl, receivedAt: now }));
  return json(201, true, '送信しました。ありがとうございます');
}

function upstreamFailure(e: unknown): Response {
  console.error('feedback upstream error:', e instanceof Error ? e.message : e);
  return json(502, false, '送信に失敗しました。時間をおいてお試しください');
}

async function handleForm(request: Request, deps: FeedbackDeps, config: Config, f: typeof fetch, now: Date): Promise<Response> {
  const turnstileSecret = deps.env.TURNSTILE_SECRET_KEY?.trim();
  if (!turnstileSecret) return json(503, false, UNAVAILABLE_MESSAGE);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return json(400, false, '送信内容を読み取れませんでした');
  }

  // ハニーポット：人には見えない欄に値があれば機械的な送信とみなす
  if (field(form, 'website') !== '') return json(400, false, '送信できませんでした');

  const slug = field(form, 'slug');
  // slug の欄がないのは、JSON を content-type なしで送った場合（curl -d の既定はフォームの形式）が多い
  if (!form.has('slug')) return json(400, false, 'JSON で送るときは content-type: application/json を付けてください');
  if (!deps.slugs.has(slug)) return json(400, false, '対象のノートが見つかりません');

  const id = field(form, 'submission_id').trim().toLowerCase();
  if (!UUID_RE.test(id)) return json(400, false, '送信 ID が不正です。ページを再読み込みしてください');

  const content = checkContent(field(form, 'body'), field(form, 'location'));
  if (content instanceof Response) return content;

  const turnstileToken = field(form, 'cf-turnstile-response');
  if (!turnstileToken) return json(400, false, '確認（Turnstile）が完了していません');

  try {
    if (!(await verifyTurnstile(f, turnstileSecret, turnstileToken, id))) {
      return json(403, false, '確認（Turnstile）に失敗しました。もう一度お試しください');
    }
    return await accept(f, config, deps, now, { via: 'form', slug, id, ...content });
  } catch (e) {
    return upstreamFailure(e);
  }
}

/** slug そのもの、またはノートの URL・パス（/notes/<slug>/）から slug を取り出す */
function slugFrom(value: string): string {
  const v = value.trim();
  const m = /\/notes\/([^/?#]+)/.exec(v);
  return m ? m[1] : v;
}

/** 送り先のキー（target の値）、または送り先の URL から、ノート以外の送り先のキーを引く */
function targetFrom(value: string): string | undefined {
  const v = value.trim().replace(/\/+$/, '');
  if (Object.hasOwn(FEEDBACK_TARGETS, v)) return v;
  return Object.keys(FEEDBACK_TARGETS).find((k) => {
    const url = FEEDBACK_TARGETS[k].url;
    return v === url || v.startsWith(`${url}/`) || v.startsWith(`${url}.git`);
  });
}

const TARGET_NAMES = CURRENT_TARGETS.map(([key]) => key).join('・');

async function handleAgent(request: Request, deps: FeedbackDeps, config: Config, f: typeof fetch, now: Date): Promise<Response> {
  if (isOn(deps.env.FEEDBACK_AGENT_DISABLED)) return json(503, false, AGENT_DISABLED_MESSAGE);

  const tooLarge = () => json(413, false, `送信内容が大きすぎます（${MAX_JSON_BYTES / 1024} KB まで）`);
  if (Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BYTES) return tooLarge();

  let data: unknown;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw) > MAX_JSON_BYTES) return tooLarge();
    data = JSON.parse(raw);
  } catch {
    return json(400, false, 'JSON を読み取れませんでした');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return json(400, false, 'JSON のオブジェクト（slug または target・body・location）を送ってください');
  }

  const o = data as Record<string, unknown>;
  const text = (name: string): string | null => {
    const v = o[name];
    return v === undefined || v === null ? '' : typeof v === 'string' ? v : null;
  };
  const fields = ['slug', 'url', 'target', 'body', 'location', 'version'] as const;
  const v = Object.fromEntries(fields.map((name) => [name, text(name)])) as Record<(typeof fields)[number], string | null>;
  if (fields.some((name) => v[name] === null)) {
    return json(400, false, `${fields.join('・')} は文字列で送ってください`);
  }
  const { slug: slugField, url: urlField, target: targetField, body: bodyField, location: locationField, version: versionField } =
    v as Record<(typeof fields)[number], string>;

  // 送り先：target があればそれ。なければ slug・url をノートとして引き、ノートでなければノート以外の送り先として引く
  let slug: string;
  let target: string | undefined;
  if (targetField.trim()) {
    target = targetFrom(targetField);
    if (!target) return json(400, false, `target は ${TARGET_NAMES} のどれかにしてください（ノートには slug を使う）`);
    slug = target;
  } else {
    const ref = slugField || urlField;
    slug = slugFrom(ref);
    if (!deps.slugs.has(slug)) {
      target = ref ? targetFrom(ref) : undefined;
      if (!target) {
        return json(400, false, `対象が見つかりません。ノートは slug（URL の /notes/<slug>/ の部分）、ノート以外は target（${TARGET_NAMES}）で指定してください`);
      }
      slug = target;
    }
  }

  const content = checkContent(bodyField, locationField);
  if (content instanceof Response) return content;

  const version = versionField.trim();
  if (version && (charLength(version) > MAX_VERSION_CHARS || !VERSION_RE.test(version))) {
    return json(400, false, `version は ${MAX_VERSION_CHARS} 字以内で、英数字と . - _ + / : @ ( ) と空白だけにしてください（例：コミットのハッシュ）`);
  }

  const id = contentId(slug, content.location, content.body);
  const gate = deps.agentGate;
  if (gate) {
    const day = startOfJstDay(now).getTime();
    if (gate.day !== day) Object.assign(gate, { day, full: false, accepted: new Set() });
    if (gate.accepted.has(id)) return json(200, true, ACCEPTED_MESSAGE);
    if (gate.full) return json(429, false, DAILY_LIMIT_MESSAGE);
    if (gate.busy) return json(429, false, '処理中の送信があります。数秒おいてから送り直してください');
    gate.busy = true;
  }
  try {
    const res = await accept(f, config, deps, now, { via: 'agent', slug, target, version: version || undefined, id, ...content });
    if (gate && (res.status === 200 || res.status === 201)) gate.accepted.add(id);
    if (gate && res.status === 429) gate.full = true;
    return res;
  } catch (e) {
    return upstreamFailure(e);
  } finally {
    if (gate) gate.busy = false;
  }
}

function isJsonRequest(request: Request): boolean {
  return (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

export async function handleFeedback(request: Request, deps: FeedbackDeps): Promise<Response> {
  const config = readConfig(deps.env);
  if (!config) return json(503, false, UNAVAILABLE_MESSAGE);
  const f = deps.fetch ?? fetch;
  const now = deps.now?.() ?? new Date();
  return isJsonRequest(request) ? handleAgent(request, deps, config, f, now) : handleForm(request, deps, config, f, now);
}
