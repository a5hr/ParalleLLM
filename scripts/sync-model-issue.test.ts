import { describe, expect, it } from 'vitest';
import {
  decide,
  findTrackingIssue,
  parseRunResult,
  renderBody,
  type Findings,
  type Issue,
  type RunResult,
} from './sync-model-issue';

const EMPTY: Findings = { missing: {}, new: {} };
const FOUND: Findings = { missing: { openrouter: ['gone:free'] }, new: { openai: ['gpt-a', 'gpt-b'] } };

const run = (findings: Findings, unchecked: string[] = []): RunResult => ({ findings, unchecked });
const issue = (findings: Findings, state: Issue['state'] = 'open', extra: Partial<Issue> = {}): Issue => ({
  number: 7,
  state,
  body: renderBody(findings),
  user: { login: 'github-actions[bot]' },
  ...extra,
});

describe('decide', () => {
  it('creates an issue only when something was detected', () => {
    expect(decide(run(FOUND), undefined)).toMatchObject({
      type: 'create',
      title: expect.stringContaining('廃止候補 1件・新モデル 2件'),
    });
    expect(decide(run(EMPTY), undefined).type).toBe('none');
  });

  it('does nothing when findings are the same, whatever their order', () => {
    const reordered = { ...FOUND, new: { openai: ['gpt-b', 'gpt-a'] } };
    expect(decide(run(reordered), issue(FOUND)).type).toBe('none');
  });

  it('recognizes the state after GitHub normalizes line endings to CRLF', () => {
    const crlf = issue(FOUND, 'open', { body: renderBody(FOUND).replaceAll('\n', '\r\n') });
    expect(decide(run(FOUND), crlf).type).toBe('none');
    expect(decide(run(FOUND, ['groq']), crlf)).toMatchObject({ reason: 'findings unchanged' });
  });

  it('updates the open issue when findings changed', () => {
    expect(decide(run({ ...FOUND, missing: {} }), issue(FOUND))).toMatchObject({ type: 'update', number: 7 });
  });

  it('closes the open issue when nothing is detected, and records the empty state', () => {
    expect(decide(run(EMPTY), issue(FOUND))).toMatchObject({ type: 'close', body: renderBody(EMPTY) });
  });

  describe('when a provider was not checked', () => {
    it('never closes the issue', () => {
      expect(decide(run(EMPTY, ['openai', 'openrouter']), issue(FOUND)).type).toBe('none');
      expect(decide(run(EMPTY, ['groq']), issue(FOUND)).type).toBe('none');
      expect(decide(run(EMPTY, ['groq']), issue(EMPTY)).type).toBe('none');
    });

    it('keeps the previous findings of that provider', () => {
      const partial = { missing: {}, new: { openai: ['gpt-a', 'gpt-b'] } };
      expect(decide(run(partial, ['openrouter']), issue(FOUND)).type).toBe('none');

      const changed = { missing: {}, new: { openai: ['gpt-c'] } };
      const action = decide(run(changed, ['openrouter']), issue(FOUND));
      expect(action).toMatchObject({ type: 'update', body: expect.stringContaining('gone:free') });
    });

    it('leaves the issue alone when the recorded state is unusable', () => {
      const edited = issue(FOUND, 'open', { body: renderBody(FOUND).replace('gpt-a', 'gpt-z') });
      expect(decide(run(FOUND, ['groq']), edited).type).toBe('none');
    });
  });

  describe('when the issue was closed', () => {
    it('stays closed while findings are the same', () => {
      expect(decide(run(FOUND), issue(FOUND, 'closed')).type).toBe('none');
    });

    it('reopens the same issue when something new is found', () => {
      const more = { ...FOUND, new: { openai: ['gpt-a', 'gpt-b', 'gpt-c'] } };
      expect(decide(run(more), issue(FOUND, 'closed'))).toMatchObject({ type: 'reopen', number: 7 });
    });

    it('stays closed when findings only shrank, but reopens if they return', () => {
      const less = { ...FOUND, missing: {} };
      const shrunk = decide(run(less), issue(FOUND, 'closed'));
      expect(shrunk.type).toBe('update');
      expect(decide(run(FOUND), issue(less, 'closed')).type).toBe('reopen');

      expect(decide(run(EMPTY), issue(FOUND, 'closed')).type).toBe('update');
      expect(decide(run(EMPTY), issue(EMPTY, 'closed')).type).toBe('none');
      expect(decide(run(FOUND), issue(EMPTY, 'closed')).type).toBe('reopen');
    });
  });
});

describe('findTrackingIssue', () => {
  it('ignores issues by other authors, pull requests and bodies without a leading marker', () => {
    expect(
      findTrackingIssue([
        issue(FOUND, 'open', { user: { login: 'someone' } }),
        issue(FOUND, 'open', { user: null }),
        issue(FOUND, 'open', { pull_request: {} }),
        issue(FOUND, 'open', { body: `quoted: ${renderBody(FOUND)}` }),
        issue(FOUND, 'open', { body: null }),
      ])
    ).toBeUndefined();
  });

  it('prefers the open issue', () => {
    const issues = [issue(FOUND, 'closed', { number: 9 }), issue(FOUND, 'open', { number: 3 })];
    expect(findTrackingIssue(issues)?.number).toBe(3);
  });
});

describe('renderBody', () => {
  it('puts missing models first and collapses new models', () => {
    const body = renderBody(FOUND);
    expect(body.indexOf('`gone:free`')).toBeLessThan(body.indexOf('<details>'));
    expect(body.indexOf('<details>')).toBeLessThan(body.indexOf('`gpt-a`'));
  });

  it('neutralizes untrusted IDs and still round-trips them', () => {
    const evil = { missing: {}, new: { openai: ['`@octocat` --><img>\n</details>\n<!-- hash:0 -->$(id)'] } };
    const body = renderBody(evil);
    expect(body).not.toMatch(/@[a-z]/i);
    expect(body.match(/<\/details>$/gm)).toHaveLength(1);
    expect(body.split('\n').filter((l) => l.includes('$(id)') && l.startsWith('- '))).toHaveLength(1);
    expect(decide(run(evil), issue(evil)).type).toBe('none');
    expect(decide(run(evil, ['groq']), issue(evil))).toMatchObject({ reason: 'findings unchanged' });
  });

  it('stays under the size limit and still detects unchanged findings', () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `モデル-${i}-${'x'.repeat(100)}`);
    const huge = { missing: { groq: ['gone'] }, new: { openai: ids } };
    const body = renderBody(huge);
    expect(Buffer.byteLength(body)).toBeLessThan(65_536);
    expect(body).toContain('`gone`');
    expect(body).toMatch(/ほか \d+件/);
    expect(body).toContain('</details>');
    expect(decide(run(huge), issue(huge)).type).toBe('none');
    expect(decide(run(huge, ['groq']), issue(huge)).type).toBe('none');
  });
});

describe('parseRunResult', () => {
  it('groups models by provider', () => {
    const json = JSON.stringify({
      newModels: [{ provider: 'openai', id: 'b', name: 'B' }, { provider: 'openai', id: 'a' }],
      missingModels: [{ provider: 'groq', id: 'c' }],
      uncheckedProviders: ['google'],
    });
    expect(parseRunResult(json)).toEqual({
      findings: { missing: { groq: ['c'] }, new: { openai: ['a', 'b'] } },
      unchecked: ['google'],
    });
  });
});
