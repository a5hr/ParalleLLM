/**
 * Keeps a single GitHub issue in sync with the findings of update-models.ts
 * (models missing from provider APIs, and new models not in `include`).
 *
 * Env: UPDATE_FINDINGS_PATH, GITHUB_REPOSITORY, GH_TOKEN (used by the gh CLI).
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';

// ── Types ──────────────────────────────────────────────────────────────

/** Model IDs per provider, for each kind of finding */
export interface Findings {
  missing: Record<string, string[]>;
  new: Record<string, string[]>;
}

export interface RunResult {
  findings: Findings;
  /** Providers that could not be checked in this run (e.g. fetch failure) */
  unchecked: string[];
}

export interface Issue {
  number: number;
  state: 'open' | 'closed';
  body: string | null;
  user: { login: string } | null;
  pull_request?: unknown;
}

export type Action =
  | { type: 'none'; reason: string }
  | { type: 'create'; title: string; body: string }
  | {
      type: 'update' | 'reopen' | 'close';
      number: number;
      title: string;
      body: string;
    };

// ── Constants ──────────────────────────────────────────────────────────

const BOT_LOGIN = 'github-actions[bot]';
const MARKER = '<!-- parallellm:model-update-issue -->';
// GitHub allows 65,536 characters; measured in bytes here, which is stricter
const MAX_BODY_BYTES = 60_000;
const MAX_STATE_BYTES = 24_000;
const MAX_ID_LENGTH = 200;

// ── Findings ───────────────────────────────────────────────────────────

const KINDS = ['missing', 'new'] as const;

/** Drop duplicates and empty providers, and sort, so equal findings serialize equally */
function normalize(findings: Findings): Findings {
  const sorted = (byProvider: Record<string, string[]>) =>
    Object.fromEntries(
      Object.keys(byProvider)
        .sort()
        .map((p) => [p, [...new Set(byProvider[p])].sort()] as const)
        .filter(([, ids]) => ids.length > 0)
    );
  return { missing: sorted(findings.missing), new: sorted(findings.new) };
}

function count(byProvider: Record<string, string[]>): number {
  return Object.values(byProvider).reduce((n, ids) => n + ids.length, 0);
}

function isEmpty(findings: Findings): boolean {
  return count(findings.missing) + count(findings.new) === 0;
}

function hash(findings: Findings): string {
  return createHash('sha256').update(JSON.stringify(normalize(findings))).digest('hex');
}

/** Providers that were not checked keep whatever the issue recorded for them */
function carryOver(run: RunResult, previous: Findings | null): Findings {
  const merged: Findings = { missing: { ...run.findings.missing }, new: { ...run.findings.new } };
  for (const provider of run.unchecked) {
    for (const kind of KINDS) {
      merged[kind][provider] = previous?.[kind][provider] ?? [];
    }
  }
  return normalize(merged);
}

function hasAdditions(current: Findings, previous: Findings): boolean {
  return KINDS.some((kind) =>
    Object.entries(current[kind]).some(([provider, ids]) =>
      ids.some((id) => !previous[kind][provider]?.includes(id))
    )
  );
}

/** Convert the JSON written by update-models.ts */
export function parseRunResult(json: string): RunResult {
  const raw = JSON.parse(json) as {
    newModels: Array<{ provider: string; id: string }>;
    missingModels: Array<{ provider: string; id: string }>;
    uncheckedProviders: string[];
  };
  const group = (models: Array<{ provider: string; id: string }>) => {
    const byProvider: Record<string, string[]> = {};
    for (const m of models) (byProvider[m.provider] ??= []).push(m.id);
    return byProvider;
  };
  return {
    findings: normalize({ missing: group(raw.missingModels), new: group(raw.newModels) }),
    unchecked: raw.uncheckedProviders,
  };
}

// ── Hidden state in the issue body ─────────────────────────────────────

/** JSON that can neither end the HTML comment nor contain a mention */
function encodeState(findings: Findings): string {
  return JSON.stringify(findings).replace(
    /[<>@&-]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

function isFindings(value: unknown): value is Findings {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  return (
    isRecord(value) &&
    KINDS.every((kind) => {
      const byProvider = value[kind];
      return (
        isRecord(byProvider) &&
        Object.values(byProvider).every(
          (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string')
        )
      );
    })
  );
}

function readState(body: string): { hash: string | null; findings: Findings | null } {
  const storedHash = body.match(/^<!-- hash:([0-9a-f]{64}) -->\r?$/m)?.[1] ?? null;
  const json = body.match(/^<!-- state:(.*) -->\r?$/m)?.[1];
  let findings: Findings | null = null;
  try {
    const parsed: unknown = json ? JSON.parse(json) : null;
    // Ignore a state that was edited by hand or cut off
    if (isFindings(parsed) && hash(parsed) === storedHash) findings = normalize(parsed);
  } catch {
    // Treated as unknown
  }
  return { hash: storedHash, findings };
}

// ── Rendering ──────────────────────────────────────────────────────────

/** Render an untrusted ID as a code span: no markup, no line breaks, no mentions */
function code(id: string): string {
  const safe = id
    .slice(0, MAX_ID_LENGTH)
    .replace(/[\s\p{C}]+/gu, ' ')
    .replaceAll('`', "'")
    .replaceAll('@', '@\u200b')
    .trim();
  return `\`${safe || '(empty)'}\``;
}

function renderTitle(findings: Findings): string {
  return `[自動] モデル定義の確認: 廃止候補 ${count(findings.missing)}件・新モデル ${count(findings.new)}件`;
}

export function renderBody(findings: Findings): string {
  const state = encodeState(findings);
  const head = [
    MARKER,
    `<!-- hash:${hash(findings)} -->`,
    ...(Buffer.byteLength(state) <= MAX_STATE_BYTES ? [`<!-- state:${state} -->`] : []),
    '',
  ];
  const foot = [
    '',
    '---',
    'この Issue は Update Models ワークフローが自動で更新します。本文を編集しても、次の更新で上書きされます。',
    '取得に失敗したプロバイダーは、前回の検出結果を残しています。',
  ];

  if (isEmpty(findings)) {
    return [...head, '廃止候補・新モデルの検出は 0件です。', ...foot].join('\n');
  }

  let budget =
    MAX_BODY_BYTES - Buffer.byteLength([...head, ...foot].join('\n')) - 2_000; // fixed text below
  const list = (byProvider: Record<string, string[]>) => {
    const lines: string[] = [];
    let omitted = 0;
    for (const [provider, ids] of Object.entries(byProvider)) {
      for (const id of ids) {
        const line = `- ${provider}: ${code(id)}`;
        const size = Buffer.byteLength(line) + 1;
        if (omitted > 0 || size > budget) {
          omitted++;
          continue;
        }
        budget -= size;
        lines.push(line);
      }
    }
    if (omitted > 0) lines.push('', `ほか ${omitted}件は、本文の上限のため省略しました。`);
    return lines;
  };

  const lines: string[] = [];
  lines.push(`## ⚠️ 廃止候補: ${count(findings.missing)}件`, '');
  if (count(findings.missing) > 0) {
    lines.push(
      '`include` にありますが、プロバイダーの API にありません。廃止なら `data/model-overrides.json` の `include` から外してください。',
      '',
      ...list(findings.missing)
    );
  } else {
    lines.push('ありません。');
  }
  lines.push('', `## 🆕 新モデル: ${count(findings.new)}件`, '');
  if (count(findings.new) > 0) {
    lines.push(
      'API にありますが、`include` にありません。採用するものだけ `include` に追加してください。',
      '',
      '<details>',
      '<summary>一覧を開く</summary>',
      '',
      ...list(findings.new),
      '',
      '</details>'
    );
  } else {
    lines.push('ありません。');
  }
  return [...head, ...lines, ...foot].join('\n');
}

// ── Decision ───────────────────────────────────────────────────────────

/** Pick our own issue: opened by the Actions bot and starting with our marker */
export function findTrackingIssue(issues: Issue[]): Issue | undefined {
  return issues
    .filter(
      (i) => !i.pull_request && i.user?.login === BOT_LOGIN && i.body?.startsWith(MARKER)
    )
    .sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0];
}

export function decide(run: RunResult, issue: Issue | undefined): Action {
  const incomplete = run.unchecked.length > 0;
  const previous = issue ? readState(issue.body ?? '') : null;

  // Without the old findings, unchecked providers would silently vanish from the issue
  if (issue && incomplete && !previous?.findings) {
    return { type: 'none', reason: 'some providers were not checked and the recorded state is unavailable' };
  }

  const current = carryOver(run, previous?.findings ?? null);
  const content = { title: renderTitle(current), body: renderBody(current) };

  if (!issue) {
    return isEmpty(current)
      ? { type: 'none', reason: 'nothing detected' }
      : { type: 'create', ...content };
  }

  const target = { number: issue.number, ...content };
  const changed = previous?.hash !== hash(current);

  if (isEmpty(current)) {
    if (incomplete) return { type: 'none', reason: 'nothing detected, but some providers were not checked' };
    if (issue.state === 'open') return { type: 'close', ...target };
    // Record the empty state so that the same findings count as new if they come back
    return changed ? { type: 'update', ...target } : { type: 'none', reason: 'nothing detected' };
  }

  if (!changed) return { type: 'none', reason: 'findings unchanged' };
  if (issue.state === 'open') return { type: 'update', ...target };

  // Closed by the user: only something new is worth reopening for
  return !previous?.findings || hasAdditions(current, previous.findings)
    ? { type: 'reopen', ...target }
    : { type: 'update', ...target };
}

// ── GitHub access ──────────────────────────────────────────────────────

/** Arguments and payload go through argv/stdin, never through a shell */
function gh(args: string[], payload?: unknown): string {
  return execFileSync('gh', ['api', ...args, ...(payload ? ['--input', '-'] : [])], {
    encoding: 'utf-8',
    input: payload ? JSON.stringify(payload) : undefined,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

function apply(action: Exclude<Action, { type: 'none' }>, issuesPath: string): number {
  const { title, body } = action;
  if (action.type === 'create') {
    return (JSON.parse(gh(['-X', 'POST', issuesPath], { title, body })) as Issue).number;
  }
  const state = {
    update: {},
    reopen: { state: 'open' },
    close: { state: 'closed', state_reason: 'completed' },
  }[action.type];
  gh(['-X', 'PATCH', `${issuesPath}/${action.number}`], { title, body, ...state });
  return action.number;
}

function main() {
  const findingsPath = process.env.UPDATE_FINDINGS_PATH;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!findingsPath || !repo) {
    throw new Error('UPDATE_FINDINGS_PATH and GITHUB_REPOSITORY are required');
  }
  if (!existsSync(findingsPath)) {
    console.log('::warning::update-models produced no findings; tracking issue left as is.');
    return;
  }

  const run = parseRunResult(readFileSync(findingsPath, 'utf-8'));
  const issuesPath = `repos/${repo}/issues`;
  const query = `state=all&creator=${encodeURIComponent(BOT_LOGIN)}&per_page=100`;
  const pages = JSON.parse(gh(['--paginate', '--slurp', `${issuesPath}?${query}`])) as Issue[][];

  const action = decide(run, findTrackingIssue(pages.flat()));
  if (action.type === 'none') {
    console.log(`Tracking issue: no action (${action.reason}).`);
    return;
  }
  console.log(`Tracking issue: ${action.type} #${apply(action, issuesPath)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
