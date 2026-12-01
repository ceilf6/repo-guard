import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExternalDispatcherConfig,
  candidateFromSearchItem,
  externalMarker,
  extractExternalUserPrompt,
  hasExternalMarker,
  isExternalTriggerComment,
  parseMaxReviews,
  publishExternalPRReviewIfCurrent,
  runExternalDispatchLoop,
  selectUnprocessedTrigger,
  validateExternalDispatcherConfig,
} from '../scripts/external-dispatcher-logic.mjs';

test('buildExternalDispatcherConfig keeps claude-code prompt-only regardless of env', () => {
  const config = buildExternalDispatcherConfig({
    CEILF6_GITHUB_TOKEN: 'gh-token',
    REVIEW_ENGINE: 'claude-code',
    CLAUDE_CODE_MODEL: 'opus',
    REVIEW_WORKSPACE: '/srv/should-be-ignored',
  });
  assert.equal(config.engine, 'claude-code');
  assert.equal(config.claudeModel, 'opus');
  assert.equal(config.workspace, '');
});

test('validateExternalDispatcherConfig requires an api key only for non-dry-run api engine', () => {
  assert.deepEqual(
    validateExternalDispatcherConfig(buildExternalDispatcherConfig({
      CEILF6_GITHUB_TOKEN: 'gh-token',
      REVIEW_ENGINE: 'claude-code',
    })),
    [],
  );
  assert.deepEqual(
    validateExternalDispatcherConfig(buildExternalDispatcherConfig({
      CEILF6_GITHUB_TOKEN: 'gh-token',
      REVIEW_ENGINE: 'agy',
    })),
    [],
  );
  assert.deepEqual(
    validateExternalDispatcherConfig(buildExternalDispatcherConfig({
      CEILF6_GITHUB_TOKEN: 'gh-token',
      DRY_RUN: 'true',
    })),
    [],
  );
  assert.deepEqual(
    validateExternalDispatcherConfig(buildExternalDispatcherConfig({ CEILF6_GITHUB_TOKEN: 'gh-token' })),
    ['LLM_API_KEY is required unless DRY_RUN=true or engine is claude-code or agy'],
  );
  assert.deepEqual(
    validateExternalDispatcherConfig(buildExternalDispatcherConfig({ REVIEW_ENGINE: 'claude-code' })),
    ['CEILF6_GITHUB_TOKEN is required'],
  );
});

test('external markers are stable and detectable in prior comments', () => {
  assert.equal(externalMarker(12345), '<!-- repo-guard external trigger:12345 -->');
  assert.equal(hasExternalMarker([{ body: 'before\n<!-- repo-guard external trigger:12345 -->\nafter' }], 12345), true);
  assert.equal(hasExternalMarker([{ body: '<!-- repo-guard external trigger:999 -->' }], 12345), false);
});

test('candidateFromSearchItem extracts public PR repository and number', () => {
  assert.deepEqual(candidateFromSearchItem({
    number: 77,
    state: 'open',
    html_url: 'https://github.com/owner/repo/pull/77',
    repository_url: 'https://api.github.com/repos/owner/repo',
    pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/77' },
  }), {
    repo: 'owner/repo',
    number: 77,
    state: 'open',
    htmlUrl: 'https://github.com/owner/repo/pull/77',
  });

  assert.equal(candidateFromSearchItem({
    number: 7,
    repository_url: 'https://api.github.com/repos/owner/repo',
  }), null);
});

test('trigger comments must contain the trigger and be authored by the configured actor', () => {
  assert.equal(isExternalTriggerComment({
    body: '@ceilf6/repo-guard focus on auth',
    user: { login: 'ceilf6' },
  }, { actor: 'ceilf6' }), true);
  assert.equal(isExternalTriggerComment({
    body: '@ceilf6/repo-guard focus on auth',
    user: { login: 'someone-else' },
  }, { actor: 'ceilf6' }), false);
  assert.equal(isExternalTriggerComment({
    body: '> 🛡️ [ceilf6/repo-guard](https://github.com/ceilf6/repo-guard)\n\nold output',
    user: { login: 'ceilf6' },
  }, { actor: 'ceilf6' }), false);
});

test('selectUnprocessedTrigger chooses the newest unprocessed actor-authored trigger', () => {
  const comments = [
    { id: 1, body: '@ceilf6/repo-guard from stranger', user: { login: 'stranger' } },
    { id: 2, body: '@ceilf6/repo-guard already handled', user: { login: 'ceilf6' } },
    { id: 3, body: '<!-- repo-guard external trigger:2 -->\n\nhandled output', user: { login: 'ceilf6' } },
    { id: 4, body: 'ordinary comment', user: { login: 'ceilf6' } },
    { id: 5, body: '@ceilf6/repo-guard focus on cache invalidation', user: { login: 'ceilf6' } },
  ];

  const trigger = selectUnprocessedTrigger(comments, { actor: 'ceilf6' });

  assert.equal(trigger.id, 5);
  assert.equal(extractExternalUserPrompt(trigger.body), 'focus on cache invalidation');
});

test('selectUnprocessedTrigger returns null when all actor triggers were handled', () => {
  const comments = [
    { id: 10, body: '@ceilf6/repo-guard please review', user: { login: 'ceilf6' } },
    { id: 11, body: '<!-- repo-guard external trigger:10 -->\n\nhandled output', user: { login: 'ceilf6' } },
  ];

  assert.equal(selectUnprocessedTrigger(comments, { actor: 'ceilf6' }), null);
});

test('parseMaxReviews applies defaults and rejects invalid limits', () => {
  assert.equal(parseMaxReviews('', 3), 3);
  assert.equal(parseMaxReviews(undefined, 3), 3);
  assert.equal(parseMaxReviews('2', 3), 2);
  assert.throws(() => parseMaxReviews('0', 3), /positive integer/);
  assert.throws(() => parseMaxReviews('1.5', 3), /positive integer/);
});

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const originalFetch = globalThis.fetch;

test('publishExternalPRReviewIfCurrent skips without posting marker when review is already stale', async () => {
  let fetchCalls = 0;
  let commentCalls = 0;
  const warnings = [];

  const result = await publishExternalPRReviewIfCurrent(
    {
      review: { stale: true, reviewedHeadSha: SHA_A, currentHeadSha: SHA_B },
      repo: 'owner/repo',
      prNumber: 12,
      triggerId: 99,
      githubToken: 'tok',
    },
    {
      fetchPRInfo: async () => { fetchCalls++; return { headSha: SHA_B }; },
      postComment: async () => { commentCalls++; },
      logger: { warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, { posted: false, reason: 'stale', currentHeadSha: SHA_B });
  assert.equal(warnings.length, 1);
  assert.equal(fetchCalls, 0);
  assert.equal(commentCalls, 0);
});

test('publishExternalPRReviewIfCurrent skips without writing externalMarker when PR HEAD moved to SHA_B', async () => {
  let commentCalls = 0;
  const warnings = [];

  const result = await publishExternalPRReviewIfCurrent(
    {
      review: {
        stale: false,
        reviewedHeadSha: SHA_A,
        response: '## 代码评审报告: External PR',
      },
      repo: 'owner/repo',
      prNumber: 12,
      triggerId: 99,
      githubToken: 'tok',
    },
    {
      fetchPRInfo: async () => ({ headSha: SHA_B }),
      postComment: async () => { commentCalls++; },
      logger: { warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, {
    posted: false,
    reason: 'stale',
    currentHeadSha: SHA_B,
  });
  assert.equal(warnings.length, 1);
  assert.equal(commentCalls, 0);
});

test('publishExternalPRReviewIfCurrent uses default fetchPRInfo and postComment when deps is omitted', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let remoteHead = SHA_A;
  const postedBodies = [];

  globalThis.fetch = async (url, options = {}) => {
    const urlStr = String(url);
    if (urlStr === 'https://api.github.com/repos/owner/repo/pulls/12') {
      return new Response(JSON.stringify({
        number: 12,
        title: 'External PR',
        body: '',
        html_url: 'https://github.com/owner/repo/pull/12',
        base: { ref: 'main', sha: '1'.repeat(40) },
        head: { ref: 'feat', sha: remoteHead },
        user: { login: 'contributor' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
      }), { status: 200 });
    }
    if (urlStr === 'https://api.github.com/repos/owner/repo/issues/12/comments') {
      postedBodies.push(JSON.parse(options.body).body);
      return new Response(JSON.stringify({ id: 501 }), { status: 201 });
    }
    throw new Error(`unexpected fetch: ${urlStr}`);
  };

  const posted = await publishExternalPRReviewIfCurrent({
    review: {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: '## 代码评审报告: External PR',
    },
    repo: 'owner/repo',
    prNumber: 12,
    triggerId: 99,
    githubToken: 'tok',
  });

  assert.deepEqual(posted, { posted: true });
  assert.equal(postedBodies.length, 1);
  assert.match(postedBodies[0], new RegExp(externalMarker(99)));
  assert.match(postedBodies[0], /## 代码评审报告: External PR/);

  // Now advance remoteHead to SHA_B and omit deps again — no second comment may be posted.
  remoteHead = SHA_B;
  const skipped = await publishExternalPRReviewIfCurrent({
    review: {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: '## 代码评审报告: Stale External PR',
    },
    repo: 'owner/repo',
    prNumber: 12,
    triggerId: 100,
    githubToken: 'tok',
  });

  assert.deepEqual(skipped, {
    posted: false,
    reason: 'stale',
    currentHeadSha: SHA_B,
  });
  assert.equal(postedBodies.length, 1);
});

test('runExternalDispatchLoop counts stale-after-LLM attempts toward maxReviews budget', async () => {
  const buildCalls = [];
  let publishCalls = 0;

  const summary = await runExternalDispatchLoop(
    [
      { repo: 'o/r1', number: 1, state: 'open' },
      { repo: 'o/r2', number: 2, state: 'open' },
    ],
    {
      githubToken: 'tok',
      actor: 'ceilf6',
      trigger: '@ceilf6/repo-guard',
      maxReviews: 1,
      dryRun: false,
      engine: 'api',
      provider: 'openai',
      model: 'gpt-4o',
      claudeModel: '',
      codexModel: '',
      agyModel: '',
      workspace: '',
      apiKey: 'sk-test',
      baseURL: '',
      structuredOutput: 'auto',
      providerOrder: '',
      extraInstructions: '',
    },
    {
      listIssueComments: async (repo) => [
        { id: repo === 'o/r1' ? 10 : 20, user: { login: 'ceilf6' }, body: '@ceilf6/repo-guard check' },
      ],
      buildPRReview: async (cfg) => {
        buildCalls.push(`${cfg.repo}#${cfg.prNumber}`);
        return { stale: false, reviewedHeadSha: SHA_A, response: 'review' };
      },
      publishExternalPRReviewIfCurrent: async () => {
        publishCalls++;
        return { posted: false, reason: 'stale', currentHeadSha: SHA_B };
      },
      logger: { log() {}, warn() {} },
    },
  );

  assert.deepEqual(buildCalls, ['o/r1#1']);
  assert.equal(publishCalls, 1);
  assert.deepEqual(summary, { attempted: 1, posted: 0 });
});
