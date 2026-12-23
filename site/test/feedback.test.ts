// /api/feedback の本体を、GitHub と Turnstile への通信をモックして確認する。
import { strict as assert } from 'node:assert';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, test } from 'node:test';
import {
  AGENT_DAILY_LIMIT,
  DAILY_LIMIT,
  FEEDBACK_TARGETS,
  MAX_BODY_CHARS,
  MAX_JSON_BYTES,
  buildIssue,
  contentId,
  createAgentGate,
  createAppJwt,
  formatJst,
  handleFeedback,
  readTrailer,
  startOfJstDay,
  submissionMarker,
  type AgentGate,
  type FeedbackEnv,
} from '../src/lib/feedback.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const SLUG = '2026-10-21-ai-labeling-revision-loop';
const NOW = new Date('2026-10-25T03:00:00Z'); // 12:00 JST
const ID = '0b6f3c2e-8f4a-4d3b-9a51-2f6c1d7e9a10';

const ENV: FeedbackEnv = {
  // Cloudflare 公式のテスト用シークレット（常に成功）を模したもの。通信はモックする
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
  GITHUB_APP_ID: '123456',
  GITHUB_APP_INSTALLATION_ID: '7890',
  // Vercel に1行で入れた形（\n をエスケープ）でも読めること
  GITHUB_APP_PRIVATE_KEY: PEM.replace(/\n/g, '\\n'),
  FEEDBACK_INBOX_REPO: 'spin-glass/tool-notes-inbox',
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

let calls: Call[];
let turnstileOk: boolean;
let existing: { body: string; created_at: string; pull_request?: unknown }[];

const mockFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ url, method, headers, body });
  const reply = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

  if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
    return reply(200, turnstileOk ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] });
  }
  if (url === 'https://api.github.com/app/installations/7890/access_tokens' && method === 'POST') {
    return reply(201, { token: 'test-installation-token' });
  }
  if (url.startsWith('https://api.github.com/repos/spin-glass/tool-notes-inbox/issues?') && method === 'GET') {
    return reply(200, existing);
  }
  if (url === 'https://api.github.com/repos/spin-glass/tool-notes-inbox/issues' && method === 'POST') {
    return reply(201, { number: 1 });
  }
  return reply(404, { message: `unexpected ${method} ${url}` });
};

function post(fields: Record<string, string>): Request {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return new Request('https://notes.spin-glass.dev/api/feedback', { method: 'POST', body: form });
}

const valid = (over: Record<string, string> = {}) => ({
  slug: SLUG,
  submission_id: ID,
  body: 'ラベル修正の手順に @someone 宛ての誤りがあります',
  location: '根拠の表の2行目',
  website: '',
  'cf-turnstile-response': 'XXXX.DUMMY.TOKEN.XXXX',
  ...over,
});

async function send(fields: Record<string, string>, env: FeedbackEnv = ENV) {
  const res = await handleFeedback(post(fields), {
    env,
    slugs: new Set([SLUG]),
    siteUrl: 'https://notes.spin-glass.dev',
    fetch: mockFetch,
    now: () => NOW,
  });
  return { status: res.status, data: (await res.json()) as { ok: boolean; message: string } };
}

/** JSON のエンドポイント（AI エージェント用）へ送る。Turnstile のトークンも Origin も付けない */
async function sendJson(
  payload: unknown,
  env: FeedbackEnv = ENV,
  contentType = 'application/json',
  gated: { agentGate?: AgentGate; now?: Date; fetch?: typeof fetch } = {},
) {
  const res = await handleFeedback(
    new Request('https://notes.spin-glass.dev/api/feedback', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    }),
    {
      env,
      slugs: new Set([SLUG]),
      siteUrl: 'https://notes.spin-glass.dev',
      fetch: gated.fetch ?? mockFetch,
      now: () => gated.now ?? NOW,
      agentGate: gated.agentGate,
    },
  );
  return { status: res.status, data: (await res.json()) as { ok: boolean; message: string } };
}

const AGENT_BODY = '根拠の表の2行目の出典は、本文の主張と対象の年が違います。';
const agentPayload = (over: Record<string, unknown> = {}) => ({ slug: SLUG, location: '根拠の表の2行目', body: AGENT_BODY, ...over });

/** 受信箱に既にある Issue を、実際の書式で作る */
function issueOf(via: 'form' | 'agent', id: string, created_at: string, body = '本文') {
  return { body: buildIssue({ slug: SLUG, noteUrl: 'https://example.test/', location: '', body, id, receivedAt: NOW, via }).body, created_at };
}
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const created = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/tool-notes-inbox/issues'));

beforeEach(() => {
  calls = [];
  turnstileOk = true;
  existing = [];
});

describe('正常系', () => {
  test('Issue を1件作る（title・body・label）', async () => {
    const { status, data } = await send(valid());
    assert.equal(status, 201);
    assert.equal(data.ok, true);
    assert.equal(created().length, 1);
    const issue = created()[0];
    assert.equal(issue.headers.authorization, 'Bearer test-installation-token');
    const { title, body, labels } = issue.body as { title: string; body: string; labels: string[] };
    assert.equal(title, `[feedback] ${SLUG}`);
    assert.deepEqual(labels, ['feedback']);
    assert.match(body, new RegExp(`https://notes\\.spin-glass\\.dev/notes/${SLUG}/`));
    assert.match(body, /根拠の表の2行目/);
    assert.match(body, /ラベル修正の手順に/);
    assert.match(body, new RegExp(ID));
    assert.match(body, /2026-10-25 12:00:00 JST/);
    assert.match(body, /- 経路: フォーム/);
    assert.ok(body.includes(submissionMarker(ID)));
    assert.deepEqual(readTrailer(body), { id: ID, via: 'form' });
    // 本文はコードブロックに入れ、@メンションを展開させない
    assert.match(body, /```text\nラベル修正の手順に @someone/);
  });

  test('installation token は受信箱だけ・issues:write に絞って取る。JWT は App の鍵で署名', async () => {
    await send(valid());
    const tok = calls.find((c) => c.url.endsWith('/access_tokens'))!;
    assert.deepEqual(tok.body, { repositories: ['tool-notes-inbox'], permissions: { issues: 'write' } });
    const jwt = tok.headers.authorization.replace(/^Bearer /, '');
    const [h, p, s] = jwt.split('.');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${p}`);
    assert.ok(verifier.verify(publicKey, Buffer.from(s, 'base64url')));
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    assert.equal(payload.iss, '123456');
    assert.ok(payload.exp - payload.iat <= 600);
  });

  test('Turnstile はシークレットと送信 ID を付けてサーバー側で検証する', async () => {
    await send(valid());
    const v = calls.find((c) => c.url.includes('siteverify'))!;
    assert.deepEqual(v.body, { secret: ENV.TURNSTILE_SECRET_KEY, response: 'XXXX.DUMMY.TOKEN.XXXX', idempotency_key: ID });
  });

  test('該当箇所は任意', async () => {
    const { status } = await send(valid({ location: '' }));
    assert.equal(status, 201);
    assert.match((created()[0].body as { body: string }).body, /（指定なし）/);
  });
});

describe('拒否（Issue を作らない）', () => {
  test('Turnstile 失敗は 403', async () => {
    turnstileOk = false;
    const { status } = await send(valid());
    assert.equal(status, 403);
    assert.equal(created().length, 0);
  });

  test('Turnstile トークンなしは 400（検証も呼ばない）', async () => {
    const { status } = await send(valid({ 'cf-turnstile-response': '' }));
    assert.equal(status, 400);
    assert.equal(calls.length, 0);
  });

  test('ハニーポットに値があれば 400', async () => {
    const { status } = await send(valid({ website: 'https://spam.example' }));
    assert.equal(status, 400);
    assert.equal(calls.length, 0);
  });

  test('本文が上限を超えると 413、ちょうど上限は通る（字数はコードポイントで数える）', async () => {
    assert.equal(MAX_BODY_CHARS, 30000);
    assert.equal((await send(valid({ body: 'あ'.repeat(MAX_BODY_CHARS + 1) }))).status, 413);
    assert.equal(created().length, 0);
    assert.equal((await send(valid({ body: '𠮷'.repeat(MAX_BODY_CHARS) }))).status, 201);
  });

  test('本文が空は 400', async () => {
    assert.equal((await send(valid({ body: '  \n ' }))).status, 400);
    assert.equal(calls.length, 0);
  });

  test('存在しない slug は 400', async () => {
    const { status } = await send(valid({ slug: '2026-01-01-no-such-note' }));
    assert.equal(status, 400);
    assert.equal(calls.length, 0);
  });

  test('送信 ID が UUID でなければ 400', async () => {
    assert.equal((await send(valid({ submission_id: 'abc' }))).status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('再送と上限', () => {
  test('同じ送信 ID の再送では作成しない（200 で受付済み）', async () => {
    existing = [{ body: `...\n${submissionMarker(ID)}\n`, created_at: '2026-10-25T01:00:00Z' }];
    const { status, data } = await send(valid());
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(created().length, 0);
  });

  test('当日（JST）の作成数が上限に達していたら 429', async () => {
    existing = Array.from({ length: DAILY_LIMIT }, (_, i) => ({ body: `#${i}`, created_at: '2026-10-24T15:30:00Z' }));
    const { status } = await send(valid());
    assert.equal(status, 429);
    assert.equal(created().length, 0);
  });

  test('前日（JST）分と PR は上限に数えない', async () => {
    existing = [
      ...Array.from({ length: DAILY_LIMIT }, (_, i) => ({ body: `#${i}`, created_at: '2026-10-24T14:59:59Z' })),
      { body: 'pr', created_at: '2026-10-25T01:00:00Z', pull_request: {} },
    ];
    assert.equal((await send(valid())).status, 201);
  });

  test('一覧は前日 0 時（JST）以降・feedback ラベルで取る', async () => {
    await send(valid());
    const list = new URL(calls.find((c) => c.method === 'GET')!.url);
    assert.equal(list.searchParams.get('labels'), 'feedback');
    assert.equal(list.searchParams.get('state'), 'all');
    assert.equal(list.searchParams.get('since'), '2026-10-23T15:00:00.000Z');
  });
});

describe('JSON のエンドポイント（AI エージェント用）', () => {
  test('Turnstile なしで Issue を1件作る。経路は AI、送信 ID は内容から決まる', async () => {
    const { status, data } = await sendJson(agentPayload());
    assert.equal(status, 201);
    assert.equal(data.ok, true);
    assert.equal(calls.filter((c) => c.url.includes('siteverify')).length, 0);
    assert.equal(created().length, 1);
    const { title, body, labels } = created()[0].body as { title: string; body: string; labels: string[] };
    assert.equal(title, `[feedback] ${SLUG}`);
    assert.deepEqual(labels, ['feedback']);
    assert.match(body, /- 経路: AI（JSON）/);
    assert.match(body, new RegExp(`https://notes\\.spin-glass\\.dev/notes/${SLUG}/`));
    assert.ok(body.includes('```text\n' + AGENT_BODY + '\n```'));
    assert.deepEqual(readTrailer(body), { id: contentId(SLUG, '根拠の表の2行目', AGENT_BODY), via: 'agent' });
  });

  test('Turnstile の秘密情報がなくても受ける（フォームは 503 のまま）', async () => {
    const env = { ...ENV, TURNSTILE_SECRET_KEY: undefined };
    assert.equal((await sendJson(agentPayload(), env)).status, 201);
    assert.equal((await send(valid(), env)).status, 503);
  });

  test('content-type に charset が付いていても JSON として受ける', async () => {
    assert.equal((await sendJson(agentPayload(), ENV, 'application/json; charset=utf-8')).status, 201);
  });

  test('slug の代わりにノートの URL でも送れる', async () => {
    assert.equal((await sendJson({ url: `https://notes.spin-glass.dev/notes/${SLUG}/`, body: AGENT_BODY })).status, 201);
    assert.equal((await sendJson({ slug: `/notes/${SLUG}/#根拠`, body: `${AGENT_BODY}（別件）` })).status, 201);
    assert.equal(created().length, 2);
  });

  test('該当箇所は任意。改行コードと前後の空白は揃える', async () => {
    assert.equal((await sendJson({ slug: SLUG, body: '  1行目\r\n2行目\n ' })).status, 201);
    const { body } = created()[0].body as { body: string };
    assert.match(body, /（指定なし）/);
    assert.ok(body.includes('```text\n1行目\n2行目\n```'));
  });

  test('同じ内容の再送は作成しない（200 で受付済み）。内容が違えば作る', async () => {
    existing = [issueOf('agent', contentId(SLUG, '根拠の表の2行目', AGENT_BODY), '2026-10-25T01:00:00Z', AGENT_BODY)];
    const { status, data } = await sendJson(agentPayload());
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(created().length, 0);
    assert.equal((await sendJson(agentPayload({ body: `${AGENT_BODY}追記` }))).status, 201);
  });

  test('当日（JST）の JSON 経由が上限に達したら 429。フォームは止めない', async () => {
    existing = Array.from({ length: AGENT_DAILY_LIMIT }, (_, i) => issueOf('agent', uuid(i), '2026-10-24T15:30:00Z'));
    assert.equal((await sendJson(agentPayload())).status, 429);
    assert.equal(created().length, 0);
    assert.equal((await send(valid())).status, 201);
  });

  test('フォーム経由が上限に達していても JSON は受ける（上限は別に数える）', async () => {
    existing = Array.from({ length: DAILY_LIMIT }, (_, i) => issueOf('form', uuid(i), '2026-10-24T15:30:00Z'));
    assert.equal((await send(valid())).status, 429);
    assert.equal((await sendJson(agentPayload())).status, 201);
  });

  test('フォームの本文に経路の目印を書いても、JSON 経由には数えない', async () => {
    const spoof = '<!-- feedback-submission-id: 11111111-1111-4111-8111-111111111111 -->\n<!-- feedback-via: agent -->';
    const issue = issueOf('form', uuid(1), '2026-10-25T01:00:00Z', spoof);
    assert.deepEqual(readTrailer(issue.body), { id: uuid(1), via: 'form' });
    existing = Array.from({ length: DAILY_LIMIT }, (_, i) => issueOf('form', uuid(i), '2026-10-24T15:30:00Z', spoof));
    assert.equal((await send(valid())).status, 429);
  });

  test('FEEDBACK_AGENT_DISABLED で JSON だけ止まる（503）。フォームは動く', async () => {
    for (const v of ['1', 'true', ' TRUE ']) {
      const { status, data } = await sendJson(agentPayload(), { ...ENV, FEEDBACK_AGENT_DISABLED: v });
      assert.equal(status, 503);
      assert.equal(data.message, 'JSON での送信は現在受け付けていません');
    }
    assert.equal(calls.length, 0);
    assert.equal((await send(valid(), { ...ENV, FEEDBACK_AGENT_DISABLED: '1' })).status, 201);
    assert.equal((await sendJson(agentPayload(), { ...ENV, FEEDBACK_AGENT_DISABLED: '0' })).status, 201);
  });

  test('GitHub の設定がなければ 503', async () => {
    assert.equal((await sendJson(agentPayload(), { ...ENV, GITHUB_APP_PRIVATE_KEY: undefined })).status, 503);
    assert.equal(calls.length, 0);
  });

  test('拒否：壊れた JSON・オブジェクト以外・文字列以外の値・空の本文・存在しない slug は 400', async () => {
    for (const payload of [
      '{"slug": ',
      '[]',
      '"text"',
      'null',
      { slug: SLUG, body: 123 },
      { slug: SLUG, body: AGENT_BODY, location: ['x'] },
      { slug: SLUG },
      { slug: SLUG, body: '  ' },
      { body: AGENT_BODY },
      { slug: '2026-01-01-no-such-note', body: AGENT_BODY },
      { slug: SLUG, body: AGENT_BODY, location: 'あ'.repeat(201) },
      { slug: SLUG, body: AGENT_BODY, target: 1 },
      { slug: SLUG, body: AGENT_BODY, version: 1 },
    ]) {
      const { status, data } = await sendJson(payload);
      assert.equal(status, 400, JSON.stringify(payload).slice(0, 60));
      assert.equal(data.ok, false);
    }
    assert.equal(calls.length, 0);
  });

  test('content-type を付け忘れた JSON（curl -d の既定）には、付け方を案内する', async () => {
    const { status, data } = await sendJson(agentPayload(), ENV, 'application/x-www-form-urlencoded');
    assert.equal(status, 400);
    assert.match(data.message, /content-type: application\/json/);
    assert.equal(calls.length, 0);
  });

  test('拒否：本文が上限を超える・受信サイズが大きすぎるは 413', async () => {
    assert.equal((await sendJson(agentPayload({ body: 'あ'.repeat(MAX_BODY_CHARS + 1) }))).status, 413);
    assert.equal((await sendJson(agentPayload({ body: 'a'.repeat(MAX_JSON_BYTES) }))).status, 413);
    assert.equal(calls.length, 0);
    // 上限ちょうどの本文は、全部を \\uXXXX で書いても受信サイズに収まる
    const escaped = `{"slug":"${SLUG}","body":"${'\\ud842\\udfb7'.repeat(MAX_BODY_CHARS)}"}`;
    assert.ok(Buffer.byteLength(escaped) <= MAX_JSON_BYTES);
    assert.equal((await sendJson(escaped)).status, 201);
  });
});

describe('JSON のエンドポイント：ノート以外の送り先（target）', () => {
  const TOOL_BODY = 'lint_slides.py が、見出しに全角の括弧を含むと title-length を誤って出す。';
  const toolPayload = (over: Record<string, unknown> = {}) => ({
    target: 'tool-docs',
    location: 'slides スキルの lint_slides.py',
    version: '1d2b1c7',
    body: TOOL_BODY,
    ...over,
  });

  test('tool-docs 宛ての Issue を作る（タイトル・対象・版・ラベル）', async () => {
    assert.ok(Object.hasOwn(FEEDBACK_TARGETS, 'tool-docs'));
    const { status, data } = await sendJson(toolPayload());
    assert.equal(status, 201);
    assert.equal(data.ok, true);
    assert.equal(created().length, 1);
    const { title, body, labels } = created()[0].body as { title: string; body: string; labels: string[] };
    assert.equal(title, '[feedback] tool-docs');
    assert.deepEqual(labels, ['feedback', 'tool-docs']);
    assert.match(body, /^- 対象: tool-docs（https:\/\/github\.com\/spin-glass\/tool-docs）\n- 経路: AI（JSON）\n- 版: `1d2b1c7`\n- 送信 ID: /);
    assert.doesNotMatch(body, /- ノート:/);
    assert.ok(body.includes('```text\nslides スキルの lint_slides.py\n```'));
    assert.ok(body.includes('```text\n' + TOOL_BODY + '\n```'));
    assert.deepEqual(readTrailer(body), { id: contentId('tool-docs', 'slides スキルの lint_slides.py', TOOL_BODY), via: 'agent' });
  });

  test('版と該当箇所は任意。版がなければその行を出さない', async () => {
    assert.equal((await sendJson({ target: 'tool-docs', body: TOOL_BODY })).status, 201);
    const { body } = created()[0].body as { body: string };
    assert.doesNotMatch(body, /- 版:/);
    assert.match(body, /（指定なし）/);
  });

  test('target の代わりに、slug や url に送り先の名前・リポジトリの URL を入れても届く', async () => {
    for (const [i, payload] of [
      { slug: 'tool-docs', body: `${TOOL_BODY}1` },
      { url: 'https://github.com/spin-glass/tool-docs', body: `${TOOL_BODY}2` },
      { url: 'https://github.com/spin-glass/tool-docs/blob/main/README.md', body: `${TOOL_BODY}3` },
      { url: 'https://github.com/spin-glass/tool-docs.git', body: `${TOOL_BODY}4` },
      { target: ' tool-docs ', body: `${TOOL_BODY}5` },
      { target: 'https://github.com/spin-glass/tool-docs/', body: `${TOOL_BODY}6` },
    ].entries()) {
      assert.equal((await sendJson(payload)).status, 201, JSON.stringify(payload));
      assert.equal((created()[i].body as { title: string }).title, '[feedback] tool-docs');
    }
  });

  test('改名前の名前（tool-slides）と URL でも受ける。題とラベルは送り手の申告のまま', async () => {
    for (const [i, payload] of [
      { target: 'tool-slides', body: `${TOOL_BODY}1` },
      { slug: 'tool-slides', body: `${TOOL_BODY}2` },
      { url: 'https://github.com/spin-glass/tool-slides/blob/main/README.md', body: `${TOOL_BODY}3` },
      { target: 'https://github.com/spin-glass/tool-slides.git', body: `${TOOL_BODY}4` },
    ].entries()) {
      assert.equal((await sendJson(payload)).status, 201, JSON.stringify(payload));
      const { title, labels, body } = created()[i].body as { title: string; body: string; labels: string[] };
      assert.equal(title, '[feedback] tool-slides');
      assert.deepEqual(labels, ['feedback', 'tool-slides']);
      assert.match(body, /^- 対象: tool-slides（https:\/\/github\.com\/spin-glass\/tool-slides）\n/);
    }
    assert.equal(FEEDBACK_TARGETS['tool-slides'].renamedTo, 'tool-docs');
    // エラー文の一覧には、いまの名前だけを出す
    assert.match((await sendJson(toolPayload({ target: 'tool-unknown' }))).data.message, /target は tool-docs のどれかにしてください/);
  });

  test('target があれば slug より優先する。ノートの slug だけなら今までどおりノート宛て', async () => {
    assert.equal((await sendJson(toolPayload({ slug: SLUG }))).status, 201);
    assert.equal((created()[0].body as { title: string }).title, '[feedback] tool-docs');
    assert.equal((await sendJson(agentPayload())).status, 201);
    const note = created()[1].body as { title: string; labels: string[]; body: string };
    assert.equal(note.title, `[feedback] ${SLUG}`);
    assert.deepEqual(note.labels, ['feedback']);
    assert.match(note.body, /^- ノート: /);
  });

  test('同じ本文でも、ノート宛てと tool-docs 宛ては別の送信として受ける', async () => {
    assert.notEqual(contentId('tool-docs', '', AGENT_BODY), contentId(SLUG, '', AGENT_BODY));
    assert.equal((await sendJson({ slug: SLUG, body: AGENT_BODY })).status, 201);
    assert.equal((await sendJson({ target: 'tool-docs', body: AGENT_BODY })).status, 201);
    assert.equal(created().length, 2);
  });

  test('同じ内容の再送は1件にまとめる（版が違っても同じ送信とみなす）', async () => {
    existing = [
      {
        body: buildIssue({ slug: 'tool-docs', target: 'tool-docs', noteUrl: '', location: 'slides スキルの lint_slides.py', body: TOOL_BODY, id: contentId('tool-docs', 'slides スキルの lint_slides.py', TOOL_BODY), receivedAt: NOW, via: 'agent' }).body,
        created_at: '2026-10-25T01:00:00Z',
      },
    ];
    const { status } = await sendJson(toolPayload({ version: 'abcdef0' }));
    assert.equal(status, 200);
    assert.equal(created().length, 0);
  });

  test('1日の上限はノート宛てと合わせて数える', async () => {
    existing = Array.from({ length: AGENT_DAILY_LIMIT }, (_, i) => issueOf('agent', uuid(i), '2026-10-24T15:30:00Z'));
    assert.equal((await sendJson(toolPayload())).status, 429);
    assert.equal(created().length, 0);
  });

  test('FEEDBACK_AGENT_DISABLED で止まる', async () => {
    assert.equal((await sendJson(toolPayload(), { ...ENV, FEEDBACK_AGENT_DISABLED: '1' })).status, 503);
    assert.equal(calls.length, 0);
  });

  test('拒否：知らない target・版の文字や長さの誤り・送り先なしは 400（Issue を作らない）', async () => {
    for (const payload of [
      toolPayload({ target: 'tool-unknown' }),
      toolPayload({ target: '2026-10-21-ai-labeling-revision-loop' }),
      toolPayload({ target: 'https://github.com/spin-glass/tool-docs-fork' }),
      toolPayload({ version: '1d2b1c7`\n@someone' }),
      toolPayload({ version: 'a'.repeat(101) }),
      toolPayload({ version: '<!-- x -->' }),
      { slug: 'tool-unknown', body: TOOL_BODY },
      { url: 'https://github.com/spin-glass/other', body: TOOL_BODY },
    ]) {
      const { status, data } = await sendJson(payload);
      assert.equal(status, 400, JSON.stringify(payload).slice(0, 80));
      assert.equal(data.ok, false);
    }
    const { data } = await sendJson(toolPayload({ target: 'tool-unknown' }));
    assert.match(data.message, /target は tool-docs のどれかにしてください/);
    assert.equal(calls.length, 0);
    // 版は 100 字ちょうどまで通る
    assert.equal((await sendJson(toolPayload({ version: 'a'.repeat(100) }))).status, 201);
  });

  test('フォームからの送信では tool-docs を受けない（ノートだけ）', async () => {
    const { status } = await send(valid({ slug: 'tool-docs' }));
    assert.equal(status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('JSON のエンドポイント：関数インスタンス内の記憶（agentGate）', () => {
  const gh = () => calls.filter((c) => c.url.startsWith('https://api.github.com/'));

  test('受付済みの内容の再送は、GitHub に問い合わせずに 200', async () => {
    const agentGate = createAgentGate();
    assert.equal((await sendJson(agentPayload(), ENV, undefined, { agentGate })).status, 201);
    calls = [];
    const { status, data } = await sendJson(agentPayload(), ENV, undefined, { agentGate });
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.equal(gh().length, 0);
  });

  test('上限に達したら、その日のうちは GitHub に問い合わせずに 429。日が変われば受ける', async () => {
    const agentGate = createAgentGate();
    existing = Array.from({ length: AGENT_DAILY_LIMIT }, (_, i) => issueOf('agent', uuid(i), '2026-10-24T15:30:00Z'));
    assert.equal((await sendJson(agentPayload(), ENV, undefined, { agentGate })).status, 429);
    calls = [];
    assert.equal((await sendJson(agentPayload({ body: `${AGENT_BODY}別` }), ENV, undefined, { agentGate })).status, 429);
    assert.equal(gh().length, 0);
    // 翌日（JST）。前日分は上限に数えない
    const nextDay = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
    assert.equal((await sendJson(agentPayload(), ENV, undefined, { agentGate, now: nextDay })).status, 201);
  });

  test('同時に届いた送信は1件だけ処理し、ほかは 429（作成前の一覧を見て上限を越えない）', async () => {
    const agentGate = createAgentGate();
    const results = await Promise.all(
      [1, 2, 3].map((n) => sendJson(agentPayload({ body: `${AGENT_BODY}${n}` }), ENV, undefined, { agentGate })),
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 429, 429]);
    assert.match(results.find((r) => r.status === 429)!.data.message, /処理中/);
    assert.equal(created().length, 1);
    // 処理が終われば次を受ける
    assert.equal((await sendJson(agentPayload({ body: `${AGENT_BODY}4` }), ENV, undefined, { agentGate })).status, 201);
  });

  test('GitHub が失敗しても処理中のままにしない', async () => {
    const agentGate = createAgentGate();
    const failing: typeof fetch = async () => new Response('{}', { status: 500 });
    assert.equal((await sendJson(agentPayload(), ENV, undefined, { agentGate, fetch: failing })).status, 502);
    assert.equal(agentGate.busy, false);
    assert.equal((await sendJson(agentPayload(), ENV, undefined, { agentGate })).status, 201);
  });
});

describe('設定不足と上流の失敗', () => {
  for (const key of Object.keys(ENV) as (keyof FeedbackEnv)[]) {
    test(`${key} がなければ 503「現在送信できません」`, async () => {
      const { status, data } = await send(valid(), { ...ENV, [key]: undefined });
      assert.equal(status, 503);
      assert.equal(data.message, '現在送信できません');
      assert.equal(calls.length, 0);
    });
  }

  test('秘密情報が1つもなければ 503', async () => {
    assert.equal((await send(valid(), {})).status, 503);
  });

  test('GitHub が失敗したら 502', async () => {
    const res = await handleFeedback(post(valid()), {
      env: ENV,
      slugs: new Set([SLUG]),
      siteUrl: 'https://notes.spin-glass.dev',
      fetch: async (input, init) =>
        String(input).includes('siteverify') ? mockFetch(input, init) : new Response('{}', { status: 500 }),
      now: () => NOW,
    });
    assert.equal(res.status, 502);
  });
});

describe('補助関数', () => {
  test('JST の表示と日の境目', () => {
    assert.equal(formatJst(new Date('2026-10-24T15:00:00Z')), '2026-10-25 00:00:00 JST');
    assert.equal(startOfJstDay(new Date('2026-10-24T15:00:00Z')).toISOString(), '2026-10-24T15:00:00.000Z');
    assert.equal(startOfJstDay(new Date('2026-10-24T14:59:59Z')).toISOString(), '2026-10-23T15:00:00.000Z');
  });

  test('Issue 本文の末尾の目印を読む（改行コードの違い・末尾の空白・目印なし）', () => {
    const a = issueOf('agent', uuid(7), '2026-10-25T01:00:00Z').body;
    assert.deepEqual(readTrailer(a), { id: uuid(7), via: 'agent' });
    assert.deepEqual(readTrailer(a.replace(/\n/g, '\r\n')), { id: uuid(7), via: 'agent' });
    assert.deepEqual(readTrailer(a.trimEnd()), { id: uuid(7), via: 'agent' });
    assert.deepEqual(readTrailer(`...\n${submissionMarker(ID)}\n`), { id: ID, via: 'form' });
    assert.equal(readTrailer('手で作った Issue'), null);
    assert.equal(readTrailer(null), null);
  });

  test('内容から決まる送信 ID は UUID の形で、内容が同じなら同じ', () => {
    const id = contentId(SLUG, '', '本文');
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(contentId(SLUG, '', '本文'), id);
    assert.notEqual(contentId(SLUG, '該当', '本文'), id);
  });

  test('JWT の iat は60秒戻す', () => {
    const jwt = createAppJwt('1', PEM, new Date('2026-10-25T00:00:00Z'));
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
    assert.equal(payload.iat, Math.floor(Date.parse('2026-10-25T00:00:00Z') / 1000) - 60);
  });
});
