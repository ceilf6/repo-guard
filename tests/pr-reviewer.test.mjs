import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPRReview, publishPRReviewIfCurrent } from '../scripts/pr-reviewer.mjs';

const originalFetch = global.fetch;

const BASE_M = '0000000000000000000000000000000000000001';
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

test.afterEach(() => {
  global.fetch = originalFetch;
});

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

// Serves the GitHub reads buildPRReview performs via Compare API, rejecting any
// fallback to /pulls/7/files so assertions prove commit-bound diff fetching.
function stubReviewFetch(modelBodies, githubRequests = []) {
  global.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('api.github.com')) {
      githubRequests.push(url);
    }
    if (url.includes('/pulls/7/files')) {
      throw new Error(`unexpected unpinned PR files fetch: ${url}`);
    }
    if (url.includes('/graphql')) {
      return jsonResponse({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } });
    }
    if (url.includes(`/compare/${BASE_M}...${SHA_A}?per_page=1`)) {
      return jsonResponse({
        files: [{
          filename: 'src/app.js',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
        }],
      });
    }
    if (url.endsWith('/pulls/7')) {
      return jsonResponse({
        number: 7,
        title: 'Add b',
        body: 'no linked issue',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main', sha: BASE_M },
        head: { ref: 'feature', sha: SHA_A },
        user: { login: 'author' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
      });
    }
    modelBodies.push(JSON.parse(options.body));
    return jsonResponse({ choices: [{ message: { content: '## 代码评审报告: Add b\n\n**处理建议:** 通过' } }] });
  };
}

function reviewConfig(overrides = {}) {
  return {
    repo: 'o/r',
    prNumber: 7,
    githubToken: 'gh-token',
    provider: 'openai',
    model: 'openai/gpt-5.6-sol',
    apiKey: 'secret',
    baseURL: 'https://openrouter.ai/api/v1',
    structuredOutput: 'off',
    ...overrides,
  };
}

test('buildPRReview routes the model request with the configured provider order', async () => {
  const modelBodies = [];
  const githubRequests = [];
  stubReviewFetch(modelBodies, githubRequests);

  const review = await buildPRReview(reviewConfig({ providerOrder: ['azure'] }));

  assert.equal(review.stale, false);
  assert.equal(review.reviewedHeadSha, SHA_A);
  assert.ok(githubRequests.some((url) => url.includes(`/compare/${BASE_M}...${SHA_A}?per_page=1`)));
  assert.equal(modelBodies.length, 1);
  assert.deepEqual(modelBodies[0].provider, { order: ['azure'] });
});

test('buildPRReview leaves the model request unrouted when no order is configured', async () => {
  const modelBodies = [];
  const githubRequests = [];
  stubReviewFetch(modelBodies, githubRequests);

  const review = await buildPRReview(reviewConfig());

  assert.equal(review.stale, false);
  assert.equal(review.reviewedHeadSha, SHA_A);
  assert.ok(githubRequests.some((url) => url.includes(`/compare/${BASE_M}...${SHA_A}?per_page=1`)));
  assert.equal(modelBodies.length, 1);
  assert.equal('provider' in modelBodies[0], false);
});

test('buildPRReview throws when prInfo.baseSha is missing instead of falling back to /pulls/7/files', async () => {
  const urls = [];
  global.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith('/pulls/7')) {
      return jsonResponse({
        number: 7,
        title: 'Missing base sha',
        body: '',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main' },
        head: { ref: 'feature', sha: SHA_A },
        user: { login: 'author' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
      });
    }
    throw new Error(`unexpected request: ${url}`);
  };

  await assert.rejects(
    () => buildPRReview(reviewConfig()),
    /base.*sha/i,
  );
  assert.equal(urls.some((url) => url.includes('/pulls/7/files')), false);
});

test('buildPRReview returns stale immediately without diff or model calls when headSha is already superseded', async () => {
  const urls = [];
  global.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith('/pulls/7')) {
      return jsonResponse({
        number: 7,
        title: 'Superseded PR',
        body: 'Closes #12',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main', sha: BASE_M },
        head: { ref: 'feature', sha: SHA_B },
        user: { login: 'author' },
        additions: 2,
        deletions: 0,
        changed_files: 1,
      });
    }
    throw new Error(`unexpected request for stale PR: ${url}`);
  };

  const result = await buildPRReview(reviewConfig({ headSha: SHA_A }));

  assert.equal(result.stale, true);
  assert.equal(result.reviewedHeadSha, SHA_A);
  assert.equal(result.currentHeadSha, SHA_B);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/pulls\/7$/);
});

test('buildPRReview pins compare diff to initial headSha even if remote head advances concurrently', async () => {
  let remoteHead = SHA_A;
  const compareUrls = [];

  global.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/7')) {
      const observedHead = remoteHead;
      // Simulate a concurrent push landing right after fetchPRInfo returns.
      remoteHead = SHA_B;
      return jsonResponse({
        number: 7,
        title: 'Concurrent push',
        body: '',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main', sha: BASE_M },
        head: { ref: 'feature', sha: observedHead },
        user: { login: 'author' },
        additions: 1,
        deletions: 0,
        changed_files: 1,
      });
    }
    if (url.includes('/compare/')) {
      compareUrls.push(url);
      return jsonResponse({
        files: [{
          filename: 'src/a.js',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
        }],
      });
    }
    if (url.includes('/graphql')) {
      return jsonResponse({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } });
    }
    return jsonResponse({ choices: [{ message: { content: '## 代码评审报告: Concurrent push\n\n**处理建议:** 批准' } }] });
  };

  const review = await buildPRReview(reviewConfig());

  assert.equal(review.stale, false);
  assert.equal(review.reviewedHeadSha, SHA_A);
  assert.deepEqual(compareUrls, [
    `https://api.github.com/repos/o/r/compare/${BASE_M}...${SHA_A}?per_page=1`,
  ]);
});

test('buildPRReview warns when PR changedFiles exceeds Compare API 300-file response', async (t) => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  t.after(() => {
    console.warn = originalWarn;
  });

  global.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/pulls/7')) {
      return jsonResponse({
        number: 7,
        title: 'Huge PR',
        body: '',
        html_url: 'https://github.com/o/r/pull/7',
        base: { ref: 'main', sha: BASE_M },
        head: { ref: 'feature', sha: SHA_A },
        user: { login: 'author' },
        additions: 305,
        deletions: 0,
        changed_files: 305,
      });
    }
    if (url.includes('/compare/')) {
      return jsonResponse({
        files: Array.from({ length: 300 }, (_, i) => ({
          filename: `src/f-${i}.js`,
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1 @@\n+export default 1;',
        })),
      });
    }
    if (url.includes('/graphql')) {
      return jsonResponse({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } });
    }
    return jsonResponse({ choices: [{ message: { content: '## 代码评审报告: Huge PR\n\n**处理建议:** 批准' } }] });
  };

  const review = await buildPRReview(reviewConfig());

  assert.ok(warnings.some((msg) => msg.includes('300/305')));
  assert.equal(review.event, 'COMMENT');
});

test('publishPRReviewIfCurrent skips on pull_request when review is already marked stale and emits ::warning::', async () => {
  let fetchCalls = 0;
  let reviewCalls = 0;
  let commentCalls = 0;
  const warnings = [];

  const result = await publishPRReviewIfCurrent(
    { stale: true, reviewedHeadSha: SHA_A, currentHeadSha: SHA_B },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok', eventName: 'pull_request' },
    {
      fetchPRInfo: async () => { fetchCalls++; return { headSha: SHA_B }; },
      postPRReview: async () => { reviewCalls++; },
      postComment: async () => { commentCalls++; },
      logger: { log() {}, warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, {
    published: false,
    reason: 'stale_before_review',
    currentHeadSha: SHA_B,
  });
  assert.ok(warnings.some((msg) => msg.startsWith('::warning::') && msg.includes('stale_before_review') && msg.includes('refs/pull/')));
  assert.equal(fetchCalls, 0);
  assert.equal(reviewCalls, 0);
  assert.equal(commentCalls, 0);
});

test('publishPRReviewIfCurrent posts PR review with commitId when HEAD is still SHA_A', async () => {
  const reviewCalls = [];
  let commentCalls = 0;

  const result = await publishPRReviewIfCurrent(
    {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: 'review markdown',
      event: 'REQUEST_CHANGES',
      inlineComments: [{ path: 'src/a.js', line: 2, body: 'fix this' }],
    },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok', eventName: 'pull_request' },
    {
      fetchPRInfo: async () => ({ headSha: SHA_A }),
      postPRReview: async (...args) => { reviewCalls.push(args); },
      postComment: async () => { commentCalls++; },
      logger: { log() {}, warn() {} },
    },
  );

  assert.deepEqual(result, { published: true, mode: 'review' });
  assert.equal(reviewCalls.length, 1);
  assert.deepEqual(reviewCalls[0][6], { commitId: SHA_A });
  assert.equal(commentCalls, 0);
});

test('publishPRReviewIfCurrent warns without posting on pull_request when pre-publish HEAD moved to SHA_B', async () => {
  let reviewCalls = 0;
  let commentCalls = 0;
  const warnings = [];

  const result = await publishPRReviewIfCurrent(
    {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: 'OLD_REVIEW_BODY_DO_NOT_POST',
      event: 'APPROVE',
      inlineComments: [],
    },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok', eventName: 'pull_request' },
    {
      fetchPRInfo: async () => ({ headSha: SHA_B }),
      postPRReview: async () => { reviewCalls++; },
      postComment: async () => { commentCalls++; },
      logger: { log() {}, warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, {
    published: false,
    reason: 'stale_before_publish',
    currentHeadSha: SHA_B,
  });
  assert.ok(warnings.some((msg) => msg.startsWith('::warning::') && msg.includes('stale_before_publish')));
  assert.equal(reviewCalls, 0);
  assert.equal(commentCalls, 0);
});

test('publishPRReviewIfCurrent warns and posts a short stale notice (without old review body) on issue_comment when stale', async () => {
  let reviewCalls = 0;
  const commentCalls = [];
  const warnings = [];

  const result = await publishPRReviewIfCurrent(
    {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: 'SECRET_OLD_REVIEW_CONCLUSION',
      event: 'REQUEST_CHANGES',
      inlineComments: [],
    },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok', eventName: 'issue_comment' },
    {
      fetchPRInfo: async () => ({ headSha: SHA_B }),
      postPRReview: async () => { reviewCalls++; },
      postComment: async (...args) => { commentCalls.push(args); },
      logger: { log() {}, warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, {
    published: false,
    reason: 'stale_before_publish',
    currentHeadSha: SHA_B,
  });
  assert.ok(warnings.some((msg) => msg.startsWith('::warning::') && msg.includes('stale_before_publish')));
  assert.equal(reviewCalls, 0);
  assert.equal(commentCalls.length, 1);
  assert.equal(commentCalls[0][0], 'o/r');
  assert.equal(commentCalls[0][1], 7);
  assert.match(commentCalls[0][2], new RegExp(SHA_A));
  assert.match(commentCalls[0][2], new RegExp(SHA_B));
  assert.doesNotMatch(commentCalls[0][2], /SECRET_OLD_REVIEW_CONCLUSION/);
});

test('publishPRReviewIfCurrent skips comment fallback when postPRReview fails and HEAD moved to SHA_B', async () => {
  let fetchCount = 0;
  let commentCalls = 0;
  const warnings = [];

  const result = await publishPRReviewIfCurrent(
    {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: 'OLD_REVIEW_BODY',
      event: 'COMMENT',
      inlineComments: [],
    },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok', eventName: 'pull_request' },
    {
      fetchPRInfo: async () => {
        fetchCount++;
        return { headSha: fetchCount === 1 ? SHA_A : SHA_B };
      },
      postPRReview: async () => {
        throw new Error('Failed to post PR review: 422 Unprocessable Entity');
      },
      postComment: async () => { commentCalls++; },
      logger: { log() {}, warn(msg) { warnings.push(String(msg)); } },
    },
  );

  assert.deepEqual(result, {
    published: false,
    reason: 'stale_after_review_error',
    currentHeadSha: SHA_B,
  });
  assert.ok(warnings.some((msg) => msg.startsWith('::warning::') && msg.includes('stale_after_review_error')));
  assert.equal(fetchCount, 2);
  assert.equal(commentCalls, 0);
});

test('publishPRReviewIfCurrent rethrows original error fail-closed when secondary fetchPRInfo fails', async () => {
  let fetchCount = 0;
  let commentCalls = 0;

  await assert.rejects(
    () => publishPRReviewIfCurrent(
      {
        stale: false,
        reviewedHeadSha: SHA_A,
        response: 'review markdown',
        event: 'COMMENT',
        inlineComments: [],
      },
      { repo: 'o/r', prNumber: 7, githubToken: 'tok' },
      {
        fetchPRInfo: async () => {
          fetchCount++;
          if (fetchCount === 1) return { headSha: SHA_A };
          throw new Error('GitHub 503');
        },
        postPRReview: async () => {
          throw new Error('original 422 review failure');
        },
        postComment: async () => { commentCalls++; },
        logger: { log() {}, warn() {} },
      },
    ),
    /original 422 review failure/,
  );

  assert.equal(fetchCount, 2);
  assert.equal(commentCalls, 0);
});

test('publishPRReviewIfCurrent falls back to plain comment with commit header when postPRReview fails and HEAD is still SHA_A', async () => {
  const commentCalls = [];

  const result = await publishPRReviewIfCurrent(
    {
      stale: false,
      reviewedHeadSha: SHA_A,
      response: '## 代码评审报告: Add b',
      event: 'REQUEST_CHANGES',
      inlineComments: [{ path: 'src/a.js', line: 999, body: 'out of range' }],
    },
    { repo: 'o/r', prNumber: 7, githubToken: 'tok' },
    {
      fetchPRInfo: async () => ({ headSha: SHA_A }),
      postPRReview: async () => {
        throw new Error('Failed to post PR review: 422 line could not be resolved');
      },
      postComment: async (...args) => { commentCalls.push(args); },
      logger: { log() {}, warn() {} },
    },
  );

  assert.deepEqual(result, { published: true, mode: 'comment_fallback' });
  assert.equal(commentCalls.length, 1);
  assert.equal(commentCalls[0][0], 'o/r');
  assert.equal(commentCalls[0][1], 7);
  assert.equal(commentCalls[0][2], `> 评审提交: \`${SHA_A}\`\n\n## 代码评审报告: Add b`);
  assert.equal(commentCalls[0][3], 'tok');
});
