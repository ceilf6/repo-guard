import test from 'node:test';
import assert from 'node:assert/strict';
import * as githubApi from '../scripts/github-api.mjs';

const {
  fetchPRCompareDiff,
  fetchPRDiff,
  fetchPRInfo,
  fetchPRLinkedIssues,
  listIssueComments,
  parseUnifiedDiffPatches,
  postPRReview,
  searchIssuesAndPullRequests,
} = githubApi;

const originalFetch = globalThis.fetch;

test('github API does not expose incremental PR diff helpers', () => {
  assert.equal('fetchBotLogin' in githubApi, false);
  assert.equal('fetchLastReviewForUser' in githubApi, false);
  assert.equal('fetchCompareDiff' in githubApi, false);
});

test('fetchPRDiff fetches and maps a single page', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify([
      {
        filename: 'scripts/review.mjs',
        status: 'modified',
        additions: 3,
        deletions: 1,
      },
    ]), { status: 200 });
  };

  const files = await fetchPRDiff('owner/repo', 7, 'token');

  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'scripts/review.mjs');
  assert.equal(files[0].patch, '');
  assert.match(calls[0], /per_page=100&page=1/);
});

test('fetchPRDiff concatenates multiple pages', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const page = new URL(String(url)).searchParams.get('page');
    const files = page === '1'
      ? Array.from({ length: 100 }, (_, index) => ({
          filename: `file-${index}.js`,
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: `@@ file ${index}`,
        }))
      : [{
          filename: 'file-100.js',
          status: 'added',
          additions: 2,
          deletions: 0,
          patch: '@@ file 100',
        }];

    return new Response(JSON.stringify(files), { status: 200 });
  };

  const files = await fetchPRDiff('owner/repo', 8, 'token');

  assert.equal(files.length, 101);
  assert.equal(files[0].filename, 'file-0.js');
  assert.equal(files[100].filename, 'file-100.js');
  assert.match(calls[0], /page=1/);
  assert.match(calls[1], /page=2/);
});

test('fetchPRDiff backfills patches omitted by GitHub for large files', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const rawDiff = [
    'diff --git a/big.js b/big.js',
    'index 111..222 100644',
    '--- a/big.js',
    '+++ b/big.js',
    '@@ -1,3 +1,3 @@',
    ' unchanged',
    '-old line',
    '+new line',
    ' trailing',
  ].join('\n');

  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), accept: options.headers?.Accept });
    if (String(url).includes('/files')) {
      return new Response(JSON.stringify([
        // GitHub omits `patch` for oversized single-file diffs.
        { filename: 'big.js', status: 'modified', additions: 1, deletions: 1 },
      ]), { status: 200 });
    }
    return new Response(rawDiff, { status: 200 });
  };

  const files = await fetchPRDiff('owner/repo', 25, 'token');

  assert.equal(files.length, 1);
  assert.match(files[0].patch, /@@ -1,3 \+1,3 @@/);
  assert.match(files[0].patch, /\+new line/);
  const rawRequest = requests.find((req) => req.accept === 'application/vnd.github.diff');
  assert.ok(rawRequest, 'expected a raw diff request with the diff media type');
  assert.match(rawRequest.url, /\/pulls\/25$/);
});

test('fetchPRDiff does not fetch the raw diff when all patches are present', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify([
      { filename: 'a.js', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' },
    ]), { status: 200 });
  };

  const files = await fetchPRDiff('owner/repo', 5, 'token');

  assert.equal(files[0].patch, '@@ -1 +1,2 @@\n a\n+b');
  assert.equal(requests.filter((url) => !url.includes('/files')).length, 0);
});

test('parseUnifiedDiffPatches keys per-file hunks by the new path', () => {
  const diff = [
    'diff --git a/src/added.js b/src/added.js',
    'new file mode 100644',
    'index 000..333',
    '--- /dev/null',
    '+++ b/src/added.js',
    '@@ -0,0 +1,2 @@',
    '+export const a = 1;',
    '+export const b = 2;',
    'diff --git a/src/gone.js b/src/gone.js',
    'deleted file mode 100644',
    'index 444..000',
    '--- a/src/gone.js',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-export const gone = true;',
  ].join('\n');

  const patches = parseUnifiedDiffPatches(diff);

  assert.deepEqual([...patches.keys()], ['src/added.js', 'src/gone.js']);
  assert.match(patches.get('src/added.js'), /^@@ -0,0 \+1,2 @@/);
  assert.match(patches.get('src/added.js'), /\+export const b = 2;/);
  assert.match(patches.get('src/gone.js'), /-export const gone = true;/);
  assert.doesNotMatch(patches.get('src/added.js'), /diff --git|\+\+\+/);
});

test('fetchPRDiff throws with status context on API failure', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => new Response('rate limited', { status: 403 });

  await assert.rejects(
    () => fetchPRDiff('owner/repo', 9, 'token'),
    /Failed to fetch PR files: 403/,
  );
});

test('searchIssuesAndPullRequests builds a search request and returns items', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({
      total_count: 1,
      items: [{
        number: 77,
        repository_url: 'https://api.github.com/repos/owner/repo',
        pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/77' },
      }],
    }), { status: 200 });
  };

  const items = await searchIssuesAndPullRequests('"@ceilf6/repo-guard" is:pr is:open', 'token', { perPage: 5 });

  assert.equal(items.length, 1);
  assert.equal(items[0].number, 77);
  const url = new URL(calls[0]);
  assert.equal(url.pathname, '/search/issues');
  assert.equal(url.searchParams.get('q'), '"@ceilf6/repo-guard" is:pr is:open');
  assert.equal(url.searchParams.get('per_page'), '5');
});

test('listIssueComments paginates PR conversation comments', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const page = new URL(String(url)).searchParams.get('page');
    const comments = page === '1'
      ? Array.from({ length: 100 }, (_, index) => ({
          id: index + 1,
          body: `comment ${index + 1}`,
          html_url: `https://github.com/owner/repo/pull/7#issuecomment-${index + 1}`,
          created_at: '2026-07-01T00:00:00Z',
          updated_at: '2026-07-01T00:00:00Z',
          user: { login: 'ceilf6' },
        }))
      : [{
          id: 101,
          body: '@ceilf6/repo-guard review',
          html_url: 'https://github.com/owner/repo/pull/7#issuecomment-101',
          created_at: '2026-07-01T00:01:00Z',
          updated_at: '2026-07-01T00:01:00Z',
          user: { login: 'ceilf6' },
        }];

    return new Response(JSON.stringify(comments), { status: 200 });
  };

  const comments = await listIssueComments('owner/repo', 7, 'token');

  assert.equal(comments.length, 101);
  assert.equal(comments[100].id, 101);
  assert.equal(comments[100].user.login, 'ceilf6');
  assert.match(calls[0], /page=1/);
  assert.match(calls[1], /page=2/);
});

test('fetchPRLinkedIssues includes GraphQL closing issues and PR body refs', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null });
    if (String(url).endsWith('/graphql')) {
      return new Response(JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              closingIssuesReferences: {
                nodes: [{
                  number: 12,
                  title: 'Add dry-run mode',
                  body: 'Acceptance criteria: dry-run never posts comments.',
                  state: 'OPEN',
                  url: 'https://github.com/owner/repo/issues/12',
                  author: { login: 'product' },
                  labels: { nodes: [{ name: 'enhancement' }] },
                }],
              },
            },
          },
        },
      }), { status: 200 });
    }

    if (String(url).endsWith('/issues/13')) {
      return new Response(JSON.stringify({
        number: 13,
        title: 'Keep default posting behavior',
        body: 'Existing workflows must keep posting reviews by default.',
        state: 'open',
        html_url: 'https://github.com/owner/repo/issues/13',
        user: { login: 'maintainer' },
        labels: [{ name: 'bug' }],
      }), { status: 200 });
    }

    throw new Error(`unexpected fetch: ${url}`);
  };

  const result = await fetchPRLinkedIssues('owner/repo', 7, {
    title: 'Implement dry-run support',
    body: 'Closes #12 and relates to #13. Ignore owner/repo#99.',
  }, 'token');

  assert.equal(result.warnings.length, 0);
  assert.deepEqual(result.issues.map((issue) => issue.number), [12, 13]);
  assert.deepEqual(result.issues[0].sources, ['linked', 'body-ref']);
  assert.deepEqual(result.issues[1].sources, ['body-ref']);
  assert.match(result.issues[0].body, /dry-run never posts/);
  assert.equal(calls.filter((call) => call.url.endsWith('/issues/12')).length, 0);
  assert.equal(calls.filter((call) => call.url.endsWith('/issues/99')).length, 0);
});

test('fetchPRLinkedIssues skips issue references that are pull requests', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/graphql')) {
      return new Response(JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              closingIssuesReferences: { nodes: [] },
            },
          },
        },
      }), { status: 200 });
    }

    return new Response(JSON.stringify({
      number: 22,
      title: 'This is actually a PR',
      body: 'Do not include this.',
      state: 'open',
      html_url: 'https://github.com/owner/repo/pull/22',
      user: { login: 'dev' },
      labels: [],
      pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/22' },
    }), { status: 200 });
  };

  const result = await fetchPRLinkedIssues('owner/repo', 8, {
    title: 'Follow-up',
    body: 'Mentioned in #22.',
  }, 'token');

  assert.deepEqual(result.issues, []);
  assert.equal(result.warnings.length, 0);
});

test('fetchPRLinkedIssues continues with degraded warning on API failure', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/graphql')) {
      return new Response(JSON.stringify({ message: 'rate limited' }), { status: 403 });
    }
    return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
  };

  const result = await fetchPRLinkedIssues('owner/repo', 9, {
    title: 'Needs context #14',
    body: '',
  }, 'token');

  assert.deepEqual(result.issues, []);
    assert.equal(result.warnings.length, 2);
    assert.match(result.warnings.join('\n'), /closing issues.*403/);
    assert.match(result.warnings.join('\n'), /#14.*404/);
});

test('githubFetch retries transient network errors and 502/503/504 responses', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      const err = new TypeError('fetch failed');
      err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
      throw err;
    }
    if (calls === 2) {
      return new Response('bad gateway', { status: 502 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const res = await githubApi.githubFetch('https://api.github.com/zen', {}, [1, 1, 1]);
  assert.equal(res.status, 200);
  assert.equal(calls, 3);
});

test('githubFetch surfaces underlying cause code when retries are exhausted', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNRESET' };
    throw err;
  };

  await assert.rejects(
    () => githubApi.githubFetch('https://api.github.com/zen', {}, [1, 1]),
    /GitHub API request failed: fetch failed \(ECONNRESET\)/,
  );
});

test('fetchPRInfo returns baseSha and headSha alongside ref names', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const baseSha = '1'.repeat(40);
  const headSha = 'a'.repeat(40);
  globalThis.fetch = async () => new Response(JSON.stringify({
    number: 7,
    title: 'Bind head SHA',
    body: 'Closes #32',
    html_url: 'https://github.com/owner/repo/pull/7',
    base: { ref: 'main', sha: baseSha },
    head: { ref: 'fix-sha', sha: headSha },
    user: { login: 'ceilf6' },
    additions: 10,
    deletions: 2,
    changed_files: 1,
  }), { status: 200 });

  const info = await fetchPRInfo('owner/repo', 7, 'token');
  assert.equal(info.base, 'main');
  assert.equal(info.baseSha, baseSha);
  assert.equal(info.head, 'fix-sha');
  assert.equal(info.headSha, headSha);
});

test('fetchPRCompareDiff requests compare with per_page=1 in a single request without pagination', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const baseSha = '1'.repeat(40);
  const headSha = 'a'.repeat(40);
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({
      files: Array.from({ length: 120 }, (_, index) => ({
        filename: `src/file-${index}.js`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: `@@ -1 +1,2 @@\n a\n+b${index}`,
      })),
    }), { status: 200 });
  };

  const files = await fetchPRCompareDiff('owner/repo', baseSha, headSha, 'token');

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0],
    `https://api.github.com/repos/owner/repo/compare/${baseSha}...${headSha}?per_page=1`,
  );
  assert.equal(files.length, 120);
  assert.equal(files[0].filename, 'src/file-0.js');
  assert.equal(files[119].filename, 'src/file-119.js');
});

test('fetchPRCompareDiff backfills missing patches from raw compare diff', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const baseSha = '1'.repeat(40);
  const headSha = 'a'.repeat(40);
  const rawDiff = [
    'diff --git a/big.js b/big.js',
    'index 111..222 100644',
    '--- a/big.js',
    '+++ b/big.js',
    '@@ -1,2 +1,2 @@',
    '-old line',
    '+new line',
  ].join('\n');

  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), accept: options.headers?.Accept });
    if (options.headers?.Accept === 'application/vnd.github.diff') {
      return new Response(rawDiff, { status: 200 });
    }
    return new Response(JSON.stringify({
      files: [{ filename: 'big.js', status: 'modified', additions: 1, deletions: 1 }],
    }), { status: 200 });
  };

  const files = await fetchPRCompareDiff('owner/repo', baseSha, headSha, 'token');

  assert.equal(files.length, 1);
  assert.match(files[0].patch, /@@ -1,2 \+1,2 @@/);
  assert.match(files[0].patch, /\+new line/);
  assert.equal(requests.length, 2);
  assert.equal(
    requests[1].url,
    `https://api.github.com/repos/owner/repo/compare/${baseSha}...${headSha}`,
  );
  assert.equal(requests[1].accept, 'application/vnd.github.diff');
});

test('fetchPRCompareDiff throws on HTTP error or missing files array', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const baseSha = '1'.repeat(40);
  const headSha = 'a'.repeat(40);

  globalThis.fetch = async () => new Response('not found', { status: 404 });
  await assert.rejects(
    () => fetchPRCompareDiff('owner/repo', baseSha, headSha, 'token'),
    /Failed to fetch PR compare diff: 404/,
  );

  globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ahead' }), { status: 200 });
  await assert.rejects(
    () => fetchPRCompareDiff('owner/repo', baseSha, headSha, 'token'),
    /Failed to fetch PR compare diff: response missing files array/,
  );
});

test('postPRReview includes commit_id only when commitId option is provided', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const payloads = [];
  globalThis.fetch = async (_url, options = {}) => {
    payloads.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: 1 }), { status: 200 });
  };

  const sha = 'a'.repeat(40);
  await postPRReview('owner/repo', 7, 'review body', 'COMMENT', [], 'token', { commitId: sha });
  await postPRReview('owner/repo', 7, 'review body', 'COMMENT', [], 'token');

  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].commit_id, sha);
  assert.equal('commit_id' in payloads[1], false);
});

test('DEFAULT_RETRY_DELAYS_MS provides >=30s total backoff across 5 retries', () => {
  assert.deepEqual(githubApi.DEFAULT_RETRY_DELAYS_MS, [1000, 2000, 4000, 8000, 15000]);
});

test('parseLastHttpHeaderBlock ignores CONNECT and redirect blocks and extracts final headers', () => {
  const raw = [
    'HTTP/1.1 200 Connection established',
    'Proxy-Agent: clash',
    '',
    'HTTP/2 302 ',
    'location: https://api.github.com/repositories/1/pulls/2',
    '',
    'HTTP/2 200 ',
    'content-type: application/json; charset=utf-8',
    'x-ratelimit-remaining: 4999',
    '',
  ].join('\r\n');

  const parsed = githubApi.parseLastHttpHeaderBlock(raw);
  assert.equal(parsed.status, 200);
  assert.deepEqual(parsed.headers, [
    ['content-type', 'application/json; charset=utf-8'],
    ['x-ratelimit-remaining', '4999'],
  ]);

  const tunnelOnly = githubApi.parseLastHttpHeaderBlock(
    'HTTP/1.1 200 Connection established\r\nProxy-Agent: clash\r\n\r\n',
  );
  assert.equal(tunnelOnly.status, 0);
  assert.deepEqual(tunnelOnly.headers, []);
});

test('curlFetch sends headers and body via stdin config without leaking token in argv and handles 204', async () => {
  const http = await import('node:http');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echoed: received.length }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const observedArgv = [];
  try {
    const secretToken = 'ghs_super_secret_token_do_not_leak';
    const bodyText = JSON.stringify({ body: '中文评审内容\nLine "2" \\ backslash' });
    const res = await githubApi.curlFetch(
      `http://127.0.0.1:${port}/reviews`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretToken}`,
          'Content-Type': 'application/json',
        },
        body: bodyText,
      },
      {
        noproxy: true,
        onSpawnArgs: (args) => observedArgv.push(...args),
      },
    );

    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { ok: true, echoed: 1 });
    assert.equal(observedArgv[0], '--disable', '--disable must be args[0] to ignore ~/.curlrc');
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].auth, `Bearer ${secretToken}`);
    assert.equal(received[0].contentType, 'application/json');
    assert.equal(received[0].body, bodyText);
    assert.equal(
      observedArgv.some((arg) => arg.includes(secretToken) || arg.includes('中文评审内容')),
      false,
      'secret token and request body must never appear in curl argv',
    );

    // Default Content-Type when omitted must NOT be application/x-www-form-urlencoded
    await githubApi.curlFetch(
      `http://127.0.0.1:${port}/plain`,
      { method: 'POST', body: '{"a":1}' },
      { noproxy: true },
    );
    assert.equal(received[1].contentType, 'text/plain;charset=UTF-8');

    const noContentRes = await githubApi.curlFetch(
      `http://127.0.0.1:${port}/no-content`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${secretToken}` } },
      { noproxy: true },
    );
    assert.equal(noContentRes.status, 204);

    await assert.rejects(
      () =>
        githubApi.curlFetch(
          `http://127.0.0.1:${port}/bad`,
          { headers: { '@evil': '1' } },
          { noproxy: true },
        ),
      /Invalid HTTP header name/,
    );
    await assert.rejects(
      () =>
        githubApi.curlFetch(
          `http://127.0.0.1:${port}/bad`,
          { headers: { 'X-Test': 'line1\r\nInjected: 1' } },
          { noproxy: true },
        ),
      /Invalid control character/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('curlFetch preserves Authorization on same-origin redirect and strips it across origins', async () => {
  const http = await import('node:http');
  const crossAuth = [];
  const sameAuth = [];

  const crossServer = http.createServer((req, res) => {
    crossAuth.push(req.headers.authorization || null);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('cross-ok');
  });
  await new Promise((resolve) => crossServer.listen(0, '127.0.0.1', resolve));
  const crossAddr = crossServer.address();
  const crossPort = typeof crossAddr === 'object' && crossAddr ? crossAddr.port : 0;

  let originPort = 0;
  const originServer = http.createServer((req, res) => {
    if (req.url === '/same-redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${originPort}/same-dest` });
      res.end();
      return;
    }
    if (req.url === '/same-dest') {
      sameAuth.push(req.headers.authorization || null);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('same-ok');
      return;
    }
    if (req.url === '/cross-redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${crossPort}/dest` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => originServer.listen(0, '127.0.0.1', resolve));
  const originAddr = originServer.address();
  originPort = typeof originAddr === 'object' && originAddr ? originAddr.port : 0;

  try {
    const sameRes = await githubApi.curlFetch(
      `http://127.0.0.1:${originPort}/same-redirect`,
      { headers: { Authorization: 'Bearer ghs_same_origin_secret' } },
      { noproxy: true },
    );
    assert.equal(await sameRes.text(), 'same-ok');
    assert.deepEqual(sameAuth, ['Bearer ghs_same_origin_secret']);

    const crossRes = await githubApi.curlFetch(
      `http://127.0.0.1:${originPort}/cross-redirect`,
      { headers: { Authorization: 'Bearer ghs_cross_origin_secret' } },
      { noproxy: true },
    );
    assert.equal(await crossRes.text(), 'cross-ok');
    assert.deepEqual(crossAuth, [null]);
  } finally {
    await new Promise((resolve) => originServer.close(resolve));
    await new Promise((resolve) => crossServer.close(resolve));
  }
});

test('postPRReview and postComment auto-recover via NATIVE_FETCH -> curlFetch with application/json', async (t) => {
  const http = await import('node:http');
  const savedNoProxy = process.env.NO_PROXY;
  const savedNoProxyLower = process.env.no_proxy;
  process.env.NO_PROXY = '127.0.0.1,localhost';
  process.env.no_proxy = '127.0.0.1,localhost';
  t.after(() => {
    globalThis.fetch = originalFetch;
    githubApi.resetCurlFallbackState();
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
    if (savedNoProxyLower === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = savedNoProxyLower;
  });

  // Ensure globalThis.fetch is the real native fetch so NATIVE_FETCH branch executes!
  globalThis.fetch = originalFetch;
  githubApi.resetCurlFallbackState();

  const curlReceived = [];
  let nodeDropCount = 0;
  const server = http.createServer((req, res) => {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua.toLowerCase().startsWith('curl/')) {
      nodeDropCount += 1;
      req.socket.destroy();
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      curlReceived.push({
        url: req.url,
        contentType: req.headers['content-type'],
        auth: req.headers.authorization,
        payload: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: curlReceived.length }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const apiBaseUrl = `http://127.0.0.1:${port}`;
  const sha = 'b'.repeat(40);

  try {
    await postPRReview('owner/repo', 91, 'LGTM body', 'APPROVE', [], 'ghs_tok_1', {
      commitId: sha,
      apiBaseUrl,
      retryDelaysMs: [1],
    });
    // Second call uses sticky curl transport without re-hitting broken native fetch
    await githubApi.postComment('owner/repo', 91, 'Comment body', 'ghs_tok_1', {
      apiBaseUrl,
      retryDelaysMs: [1],
    });

    assert.equal(nodeDropCount, 2, `expected only first call native fetch attempts to be dropped, got ${nodeDropCount}`);
    assert.equal(curlReceived.length, 2);
    assert.equal(curlReceived[0].url, '/repos/owner/repo/pulls/91/reviews');
    assert.equal(curlReceived[0].contentType, 'application/json');
    assert.equal(curlReceived[0].auth, 'Bearer ghs_tok_1');
    assert.equal(curlReceived[0].payload.commit_id, sha);
    assert.equal(curlReceived[0].payload.event, 'APPROVE');

    assert.equal(curlReceived[1].url, '/repos/owner/repo/issues/91/comments');
    assert.equal(curlReceived[1].contentType, 'application/json');
    assert.match(curlReceived[1].payload.body, /Comment body/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('githubFetch falls back to curl (proxy then noproxy) when native fetch fails with ECONNRESET or 502', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNRESET' };
    throw err;
  };

  const curlCalls = [];
  const mockCurlFallback = async (_url, _options, curlOpts) => {
    curlCalls.push(Boolean(curlOpts.noproxy));
    if (!curlOpts.noproxy) {
      throw new Error('curl proxy tunnel reset');
    }
    return new Response(JSON.stringify({ rescued: true }), { status: 200 });
  };

  const res = await githubApi.githubFetch(
    'https://api.github.com/repos/owner/repo/pulls/1/reviews',
    { method: 'POST', body: '{}' },
    [1],
    { curlFallback: mockCurlFallback },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rescued: true });
  assert.deepEqual(curlCalls, [false, true]);

  // Also rescue persistent 502 from local proxy via curl fallback
  globalThis.fetch = async () => new Response('proxy 502', { status: 502 });
  const curl502Calls = [];
  const res502 = await githubApi.githubFetch(
    'https://api.github.com/repos/owner/repo/pulls/1',
    {},
    [1],
    {
      curlFallback: async (_url, _options, curlOpts) => {
        curl502Calls.push(Boolean(curlOpts.noproxy));
        if (!curlOpts.noproxy) {
          return new Response('still 502 via proxy', { status: 502 });
        }
        return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
      },
    },
  );
  assert.equal(res502.status, 200);
  assert.deepEqual(curl502Calls, [false, true]);
});

test('githubFetch preserves original fetch error when curl fallbacks also fail', async (t) => {
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'UND_ERR_CONNECT_TIMEOUT' };
    throw err;
  };

  await assert.rejects(
    () =>
      githubApi.githubFetch(
        'https://api.github.com/zen',
        {},
        [1],
        {
          curlRetryDelayMs: 1,
          curlFallback: async () => {
            throw new Error('curl exit 28');
          },
        },
      ),
    /GitHub API request failed: fetch failed \(UND_ERR_CONNECT_TIMEOUT\).*curl fallback failed: curl exit 28/,
  );
});
