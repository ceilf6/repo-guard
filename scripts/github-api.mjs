// @ts-check

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const GITHUB_API = 'https://api.github.com';
const GITHUB_GRAPHQL_API = 'https://api.github.com/graphql';
const PAGE_SIZE = 100;
const MAX_LINKED_ISSUES = 10;
const MAX_LINKED_ISSUE_BODY_CHARS = 12000;
const HEADER = '> 🛡️ [ceilf6/repo-guard](https://github.com/ceilf6/repo-guard)\n\n';
const TRANSIENT_GITHUB_STATUSES = new Set([502, 503, 504]);
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
export const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
const NATIVE_FETCH = globalThis.fetch;
const DEFAULT_CURL_BIN = existsSync('/usr/bin/curl') ? '/usr/bin/curl' : 'curl';
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CURL_ENV_SECRET_DENYLIST = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'CEILF6_GITHUB_TOKEN',
  'LLM_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
];
const PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactCurlDiagnostic(text, maxLen = 500) {
  const redacted = String(text || '')
    .replace(/(Authorization\s*:\s*)(?:Bearer|token)\s+\S+/gi, '$1[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[REDACTED]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}...` : redacted;
}

function formatFetchError(err) {
  const base = err?.message || String(err);
  const cause = err?.cause;
  if (!cause) return base;
  const causeDetail = cause.code || cause.message || String(cause);
  return causeDetail && !base.includes(causeDetail) ? `${base} (${causeDetail})` : base;
}

function escapeCurlConfigValue(value) {
  const str = String(value);
  if (str.includes('\0') || str.includes('\r') || str.includes('\n')) {
    throw new Error('Invalid control character in curl configuration value');
  }
  return str
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t');
}

function normalizeHeaderEntries(rawHeaders) {
  if (!rawHeaders) return [];
  /** @type {Array<[string, string]>} */
  let pairs;
  if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
    pairs = [...rawHeaders.entries()];
  } else if (Array.isArray(rawHeaders)) {
    pairs = rawHeaders.map(([k, v]) => [String(k), String(v)]);
  } else {
    pairs = Object.entries(rawHeaders).map(([k, v]) => [String(k), String(v)]);
  }
  for (const [key, val] of pairs) {
    if (!HTTP_HEADER_NAME_RE.test(key)) {
      throw new Error(`Invalid HTTP header name: ${key}`);
    }
    if (val.includes('\0') || val.includes('\r') || val.includes('\n')) {
      throw new Error(`Invalid control character in HTTP header ${key}`);
    }
  }
  return pairs;
}

function buildCurlEnv(noproxy) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env };
  for (const secretKey of CURL_ENV_SECRET_DENYLIST) {
    delete env[secretKey];
  }
  if (noproxy) {
    for (const proxyKey of PROXY_ENV_KEYS) {
      delete env[proxyKey];
    }
  }
  return env;
}

export function parseLastHttpHeaderBlock(rawHeadersText) {
  let status = 0;
  /** @type {Array<[string, string]>} */
  let headers = [];
  let inBlock = false;

  for (const rawLine of String(rawHeadersText || '').split(/\r?\n/)) {
    const statusMatch = rawLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s+(.*))?$/i);
    if (statusMatch) {
      const code = Number.parseInt(statusMatch[1], 10);
      const reason = (statusMatch[2] || '').trim();
      // Ignore HTTP CONNECT proxy tunnel establishment responses so an upstream
      // failure after tunnel setup can never be mistaken for an origin 200 OK.
      if (code === 200 && /^connection\s+established$/i.test(reason)) {
        inBlock = false;
        continue;
      }
      status = code;
      headers = [];
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (rawLine === '') {
      inBlock = false;
      continue;
    }
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx > 0) {
      headers.push([rawLine.slice(0, colonIdx).trim(), rawLine.slice(colonIdx + 1).trim()]);
    }
  }

  return { status, headers };
}

export async function curlFetch(url, options = {}, curlOptions = {}) {
  const parsedUrl = new URL(String(url));
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol for curlFetch: ${parsedUrl.protocol}`);
  }
  const allowedProto = parsedUrl.protocol === 'https:' ? '=https' : '=http,https';
  const method = String(options.method || 'GET').toUpperCase();
  const hasBody = options.body !== undefined && options.body !== null;
  const maxTimeSec = Math.max(1, Number(curlOptions.maxTimeSec || 45));
  const connectTimeoutSec = Math.max(1, Number(curlOptions.connectTimeoutSec || 15));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'repo-guard-curl-'));
  const reqBodyPath = path.join(tmpDir, 'req.body');
  const resHeaderPath = path.join(tmpDir, 'res.headers');
  const resBodyPath = path.join(tmpDir, 'res.body');

  try {
    const headerEntries = normalizeHeaderEntries(options.headers);
    const hasContentType = headerEntries.some(([k]) => k.toLowerCase() === 'content-type');
    const configLines = [
      `url = "${escapeCurlConfigValue(String(url))}"`,
      'location',
    ];
    if (method === 'HEAD') {
      configLines.push('head');
    } else if (method !== 'GET' && !(method === 'POST' && hasBody)) {
      configLines.push(`request = "${escapeCurlConfigValue(method)}"`);
    }
    for (const [key, val] of headerEntries) {
      configLines.push(`header = "${escapeCurlConfigValue(`${key}: ${val}`)}"`);
    }
    if (hasBody) {
      const isBinary = options.body instanceof Uint8Array;
      const bodyData =
        typeof options.body === 'string' || isBinary
          ? options.body
          : String(options.body);
      if (!hasContentType) {
        // Prevent curl's `--data-binary` default `application/x-www-form-urlencoded`,
        // aligning with Fetch spec defaults so GitHub REST endpoints never reject JSON.
        const defaultContentType = isBinary
          ? 'application/octet-stream'
          : 'text/plain;charset=UTF-8';
        configLines.push(`header = "Content-Type: ${defaultContentType}"`);
      }
      await writeFile(reqBodyPath, bodyData, { mode: 0o600 });
      configLines.push(`data-binary = "@${escapeCurlConfigValue(reqBodyPath)}"`);
    }
    const configPayload = `${configLines.join('\n')}\n`;

    // `--disable` MUST be args[0] so curl ignores any host ~/.curlrc (verbose/fail/include).
    const args = [
      '--disable',
      '--silent',
      '--show-error',
      '--proto',
      allowedProto,
      '--proto-redir',
      allowedProto,
      '--connect-timeout',
      String(connectTimeoutSec),
      '--max-time',
      String(maxTimeSec),
      '--dump-header',
      resHeaderPath,
      '--output',
      resBodyPath,
      '--write-out',
      '%{http_code}',
    ];
    if (curlOptions.noproxy) {
      args.push('--noproxy', '*');
    }
    args.push('--config', '-');

    if (typeof curlOptions.onSpawnArgs === 'function') {
      curlOptions.onSpawnArgs([...args]);
    }

    const { stdout } = await new Promise((resolve, reject) => {
      const child = spawn(curlOptions.curlBin || DEFAULT_CURL_BIN, args, {
        cwd: tmpDir,
        env: buildCurlEnv(Boolean(curlOptions.noproxy)),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let killedByWatchdog = false;
      const watchdog = setTimeout(() => {
        killedByWatchdog = true;
        child.kill('SIGKILL');
      }, (maxTimeSec + 5) * 1000);
      if (typeof watchdog.unref === 'function') watchdog.unref();

      /** @type {Buffer[]} */
      const outChunks = [];
      /** @type {Buffer[]} */
      const errChunks = [];
      child.stdout.on('data', (chunk) => outChunks.push(Buffer.from(chunk)));
      child.stderr.on('data', (chunk) => errChunks.push(Buffer.from(chunk)));
      child.on('error', (err) => {
        clearTimeout(watchdog);
        reject(err);
      });
      child.stdin.on('error', () => {});
      child.stdin.end(configPayload, 'utf8');
      child.on('close', (code) => {
        clearTimeout(watchdog);
        const outText = Buffer.concat(outChunks).toString('utf8');
        const errText = redactCurlDiagnostic(Buffer.concat(errChunks).toString('utf8').trim());
        if (killedByWatchdog) {
          reject(new Error(`curl timed out after ${maxTimeSec}s watchdog`));
          return;
        }
        if (code !== 0) {
          reject(new Error(errText || `curl exited with code ${code}`));
          return;
        }
        resolve({ stdout: outText });
      });
    });

    const rawHeaders = existsSync(resHeaderPath) ? await readFile(resHeaderPath, 'latin1') : '';
    const parsed = parseLastHttpHeaderBlock(rawHeaders);
    const trimmedOut = stdout.trim();
    const curlCode = Number.parseInt(trimmedOut, 10);
    const status = curlCode > 0 ? curlCode : trimmedOut === '000' ? 0 : parsed.status;
    if (!status) {
      throw new Error('curl completed without an HTTP status code');
    }
    const bodyBuf =
      NULL_BODY_STATUSES.has(status) || !existsSync(resBodyPath)
        ? null
        : await readFile(resBodyPath);
    return new Response(bodyBuf, {
      status,
      headers: parsed.headers,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** @type {boolean | null} */
let preferredCurlNoproxy = null;

export function resetCurlFallbackState() {
  preferredCurlNoproxy = null;
}

async function tryCurlFallbacks(url, options, curlRunner, fallbackOpts = {}) {
  const rounds = Math.max(1, Number(fallbackOpts.rounds ?? 2));
  const retryDelayMs = Math.max(0, Number(fallbackOpts.retryDelayMs ?? 1500));
  let lastCurlErr = null;
  /** @type {Response | null} */
  let lastTransientRes = null;

  for (let round = 0; round < rounds; round++) {
    if (round > 0 && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
    for (const noproxy of [false, true]) {
      const modeLabel = noproxy ? 'curl --noproxy *' : 'curl (env proxy)';
      try {
        const res = await curlRunner(url, options, { noproxy });
        if (TRANSIENT_GITHUB_STATUSES.has(res.status)) {
          lastTransientRes = res;
          console.warn(
            `GitHub API ${modeLabel} returned HTTP ${res.status} on ${url} (round ${round + 1}/${rounds}).`,
          );
          continue;
        }
        console.warn(`GitHub API recovered via ${modeLabel} on ${url} (HTTP ${res.status}).`);
        return { res, err: null, noproxy };
      } catch (curlErr) {
        lastCurlErr = curlErr;
        console.warn(
          `GitHub API ${modeLabel} failed on ${url} (round ${round + 1}/${rounds}): ${redactCurlDiagnostic(formatFetchError(curlErr))}`,
        );
      }
    }
  }

  return { res: lastTransientRes, err: lastCurlErr, noproxy: null };
}

export async function githubFetch(
  url,
  options = {},
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  transportOptions = {},
) {
  const isDefaultNative =
    globalThis.fetch === NATIVE_FETCH && transportOptions.curlFallback === undefined;
  const curlRunner =
    transportOptions.curlFallback !== undefined
      ? transportOptions.curlFallback
      : globalThis.fetch === NATIVE_FETCH
        ? curlFetch
        : null;
  const fallbackOpts = {
    rounds: transportOptions.curlRounds ?? 2,
    retryDelayMs: transportOptions.curlRetryDelayMs ?? 1500,
  };

  if (isDefaultNative && preferredCurlNoproxy !== null && curlRunner) {
    const stickyNoproxy = preferredCurlNoproxy;
    try {
      const stickyRes = await curlRunner(url, options, { noproxy: stickyNoproxy });
      if (!TRANSIENT_GITHUB_STATUSES.has(stickyRes.status)) {
        return stickyRes;
      }
    } catch {
      // Sticky transport degraded; reset and run full fetch + fallback cycle.
    }
    preferredCurlNoproxy = null;
  }

  let attempt = 0;
  while (true) {
    try {
      const res = await globalThis.fetch(url, options);
      if (TRANSIENT_GITHUB_STATUSES.has(res.status)) {
        if (attempt < retryDelaysMs.length) {
          const delayMs = retryDelaysMs[attempt++];
          console.warn(`GitHub API HTTP ${res.status} on ${url}, retrying in ${delayMs}ms (${attempt}/${retryDelaysMs.length})...`);
          await sleep(delayMs);
          continue;
        }
        if (curlRunner) {
          const fallback = await tryCurlFallbacks(url, options, curlRunner, fallbackOpts);
          if (fallback.res) {
            if (isDefaultNative && fallback.noproxy !== null) {
              preferredCurlNoproxy = fallback.noproxy;
            }
            return fallback.res;
          }
        }
      }
      return res;
    } catch (err) {
      if (attempt < retryDelaysMs.length) {
        const delayMs = retryDelaysMs[attempt++];
        console.warn(`GitHub API network error (${formatFetchError(err)}) on ${url}, retrying in ${delayMs}ms (${attempt}/${retryDelaysMs.length})...`);
        await sleep(delayMs);
        continue;
      }
      let curlSuffix = '';
      if (curlRunner) {
        const fallback = await tryCurlFallbacks(url, options, curlRunner, fallbackOpts);
        if (fallback.res) {
          if (isDefaultNative && fallback.noproxy !== null) {
            preferredCurlNoproxy = fallback.noproxy;
          }
          return fallback.res;
        }
        if (fallback.err) {
          curlSuffix = `; curl fallback failed: ${redactCurlDiagnostic(formatFetchError(fallback.err))}`;
        }
      }
      const wrapped = new Error(`GitHub API request failed: ${formatFetchError(err)}${curlSuffix}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }
}

function headers(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function jsonHeaders(token) {
  return {
    ...headers(token),
    'Content-Type': 'application/json',
  };
}

export async function fetchAllPages(url, token, description) {
  const items = [];
  let page = 1;

  while (true) {
    const separator = url.includes('?') ? '&' : '?';
    const pagedURL = `${url}${separator}per_page=${PAGE_SIZE}&page=${page}`;
    const res = await githubFetch(pagedURL, {
      headers: headers(token),
    });
    if (!res.ok) throw new Error(`Failed to fetch ${description}: ${res.status}`);

    const pageItems = await res.json();
    items.push(...pageItems);

    if (pageItems.length < PAGE_SIZE) break;
    page++;
  }

  return items;
}

export async function searchIssuesAndPullRequests(query, token, options = {}) {
  const perPage = Math.min(Math.max(Number(options.perPage || PAGE_SIZE), 1), PAGE_SIZE);
  const url = new URL(`${GITHUB_API}/search/issues`);
  url.searchParams.set('q', query);
  url.searchParams.set('per_page', String(perPage));

  const res = await githubFetch(String(url), {
    headers: headers(token),
  });
  if (!res.ok) throw new Error(`Failed to search issues and pull requests: ${res.status}`);

  const data = await res.json();
  return data.items || [];
}

export async function fetchPRInfo(repo, prNumber, token) {
  const res = await githubFetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}`, {
    headers: headers(token),
  });
  if (!res.ok) throw new Error(`Failed to fetch PR info: ${res.status}`);
  const data = await res.json();
  return {
    number: data.number,
    title: data.title,
    body: data.body || '',
    url: data.html_url,
    base: data.base.ref,
    baseSha: data.base?.sha || '',
    head: data.head.ref,
    headSha: data.head.sha,
    user: data.user.login,
    additions: data.additions,
    deletions: data.deletions,
    changedFiles: data.changed_files,
  };
}

export async function fetchPRCompareDiff(repo, baseSha, headSha, token) {
  const compareURL = `${GITHUB_API}/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
  const res = await githubFetch(`${compareURL}?per_page=1`, {
    headers: headers(token),
  });
  if (!res.ok) throw new Error(`Failed to fetch PR compare diff: ${res.status}`);

  const data = await res.json();
  if (!Array.isArray(data?.files)) {
    throw new Error('Failed to fetch PR compare diff: response missing files array');
  }

  const files = data.files.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch || '',
  }));

  const needsBackfill = files.some((f) => !f.patch && f.additions + f.deletions > 0);
  if (needsBackfill) {
    const rawDiff = await fetchPRCompareRawDiff(repo, baseSha, headSha, token);
    if (rawDiff) {
      const patches = parseUnifiedDiffPatches(rawDiff);
      for (const file of files) {
        if (!file.patch && patches.has(file.filename)) {
          file.patch = patches.get(file.filename);
        }
      }
    }
  }

  return files;
}

export async function fetchPRCompareRawDiff(repo, baseSha, headSha, token) {
  const res = await githubFetch(
    `${GITHUB_API}/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
    {
      headers: { ...headers(token), Accept: 'application/vnd.github.diff' },
    },
  );
  if (!res.ok) {
    console.warn(`Failed to fetch raw PR compare diff: ${res.status}`);
    return null;
  }
  return res.text();
}

export async function fetchPRDiff(repo, prNumber, token) {
  const rawFiles = await fetchAllPages(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}/files`, token, 'PR files');
  const files = rawFiles.map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch || '',
  }));

  // GitHub omits the per-file `patch` for large diffs (e.g. a single file with
  // thousands of changed lines). Without the patch the reviewer sees a changed
  // file with no content and reports "diff 内容为空". Fall back to the full
  // unified diff and backfill the missing patches.
  const needsBackfill = files.some((f) => !f.patch && f.additions + f.deletions > 0);
  if (needsBackfill) {
    const rawDiff = await fetchPRRawDiff(repo, prNumber, token);
    if (rawDiff) {
      const patches = parseUnifiedDiffPatches(rawDiff);
      for (const file of files) {
        if (!file.patch && patches.has(file.filename)) {
          file.patch = patches.get(file.filename);
        }
      }
    }
  }

  return files;
}

export async function fetchPRRawDiff(repo, prNumber, token) {
  const res = await githubFetch(`${GITHUB_API}/repos/${repo}/pulls/${prNumber}`, {
    headers: { ...headers(token), Accept: 'application/vnd.github.diff' },
  });
  if (!res.ok) {
    // 406 means GitHub refused the diff (too large); degrade instead of failing
    // the whole review so metadata-only output is still posted.
    console.warn(`Failed to fetch raw PR diff: ${res.status}`);
    return null;
  }
  return res.text();
}

// Splits a unified diff (`Accept: application/vnd.github.diff`) into per-file
// patches keyed by the new file path, matching the shape of the files API
// `patch` field (hunks starting at the first `@@`, without the git header).
export function parseUnifiedDiffPatches(diffText) {
  const patches = new Map();
  if (!diffText) return patches;

  let path = null;
  let hunkLines = null;
  let collecting = false;

  const flush = () => {
    if (path && collecting && hunkLines && hunkLines.length) {
      patches.set(path, hunkLines.join('\n'));
    }
  };

  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush();
      path = pathFromDiffGitHeader(line);
      hunkLines = [];
      collecting = false;
      continue;
    }
    if (hunkLines === null) continue; // preamble before the first file section

    if (!collecting) {
      // `+++ b/<path>` is the authoritative new path; `--- ` is ignored so a
      // deletion's `+++ /dev/null` does not clobber the header-derived path.
      if (line.startsWith('+++ ')) {
        const newPath = stripDiffPathPrefix(line.slice(4));
        if (newPath) path = newPath;
        continue;
      }
      if (!line.startsWith('@@')) continue;
      collecting = true;
    }
    hunkLines.push(line);
  }
  flush();

  return patches;
}

function pathFromDiffGitHeader(line) {
  const match = line.match(/ b\/(.+)$/);
  if (!match) return null;
  return stripDiffPathPrefix(`b/${match[1]}`);
}

function stripDiffPathPrefix(raw) {
  let value = raw.trim();
  if (!value || value === '/dev/null') return null;
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2);
  return value || null;
}

export async function fetchIssue(repo, issueNumber, token) {
  const res = await githubFetch(`${GITHUB_API}/repos/${repo}/issues/${issueNumber}`, {
    headers: headers(token),
  });
  if (!res.ok) throw new Error(`Failed to fetch issue: ${res.status}`);
  const data = await res.json();
  return {
    number: data.number,
    title: data.title,
    body: data.body || '',
    labels: (data.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    user: data.user.login,
    state: data.state,
    url: data.html_url,
    pull_request: data.pull_request,
  };
}

export async function listIssueComments(repo, issueNumber, token) {
  const comments = await fetchAllPages(
    `${GITHUB_API}/repos/${repo}/issues/${issueNumber}/comments`,
    token,
    'issue comments',
  );

  return comments.map((comment) => ({
    id: comment.id,
    body: comment.body || '',
    html_url: comment.html_url || '',
    created_at: comment.created_at || '',
    updated_at: comment.updated_at || '',
    user: {
      login: comment.user?.login || '',
    },
  }));
}

export async function fetchPRLinkedIssues(repo, prNumber, prInfo, token) {
  const warnings = [];
  const issuesByNumber = new Map();

  try {
    const closingIssues = await fetchClosingIssueReferences(repo, prNumber, token);
    for (const issue of closingIssues) {
      addIssue(issuesByNumber, issue, 'linked');
    }
  } catch (err) {
    warnings.push(`获取 PR closing issues 失败: ${err.message}`);
  }

  const bodyRefs = extractIssueReferences(`${prInfo?.title || ''}\n${prInfo?.body || ''}`);
  for (const issueNumber of bodyRefs) {
    if (issuesByNumber.has(issueNumber)) {
      mergeSource(issuesByNumber.get(issueNumber), 'body-ref');
      continue;
    }
    if (issuesByNumber.size >= MAX_LINKED_ISSUES) break;

    try {
      const issue = await fetchIssue(repo, issueNumber, token);
      if (issue.pull_request) continue;
      addIssue(issuesByNumber, issue, 'body-ref');
    } catch (err) {
      warnings.push(`获取 PR 文本引用的 Issue #${issueNumber} 失败: ${err.message}`);
    }
  }

  return {
    issues: [...issuesByNumber.values()].slice(0, MAX_LINKED_ISSUES).map(truncateIssueBody),
    warnings,
  };
}

async function fetchClosingIssueReferences(repo, prNumber, token) {
  const [owner, name] = parseRepo(repo);
  const query = `
query RepoGuardLinkedIssues($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: ${MAX_LINKED_ISSUES}) {
        nodes {
          number
          title
          body
          state
          url
          author {
            login
          }
          labels(first: 20) {
            nodes {
              name
            }
          }
        }
      }
    }
  }
}`;
  const res = await githubFetch(GITHUB_GRAPHQL_API, {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify({ query, variables: { owner, name, number: Number(prNumber) } }),
  });
  if (!res.ok) throw new Error(`Failed to fetch closing issues: ${res.status}`);

  const data = await res.json();
  if (data.errors?.length) {
    throw new Error(`Failed to fetch closing issues: ${data.errors.map((err) => err.message).join('; ')}`);
  }

  return (data.data?.repository?.pullRequest?.closingIssuesReferences?.nodes || []).map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body || '',
    labels: (issue.labels?.nodes || []).map((label) => label.name),
    user: issue.author?.login || '',
    state: issue.state,
    url: issue.url,
  }));
}

function parseRepo(repo) {
  const parts = String(repo || '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repo full name: ${repo}`);
  }
  return parts;
}

function extractIssueReferences(text) {
  const refs = new Set();
  const pattern = /(?:^|[^\w/])#([1-9]\d*)\b/g;
  let match;
  while ((match = pattern.exec(text || '')) !== null) {
    refs.add(Number.parseInt(match[1], 10));
  }
  return [...refs];
}

function addIssue(issuesByNumber, issue, source) {
  if (!issue?.number || issue.pull_request) return;
  const normalized = {
    number: issue.number,
    title: issue.title || '',
    body: issue.body || '',
    labels: issue.labels || [],
    user: issue.user || '',
    state: issue.state || '',
    url: issue.url || '',
    sources: [],
  };
  issuesByNumber.set(issue.number, normalized);
  mergeSource(normalized, source);
}

function mergeSource(issue, source) {
  if (!issue.sources.includes(source)) issue.sources.push(source);
}

function truncateIssueBody(issue) {
  if (issue.body.length <= MAX_LINKED_ISSUE_BODY_CHARS) return issue;
  return {
    ...issue,
    body: issue.body.slice(0, MAX_LINKED_ISSUE_BODY_CHARS),
    bodyTruncated: true,
  };
}

export async function postComment(repo, number, body, token, options = {}) {
  const markedBody = `${HEADER}${body}`;
  const apiBase = options?.apiBaseUrl || GITHUB_API;
  const res = await githubFetch(
    `${apiBase}/repos/${repo}/issues/${number}/comments`,
    {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ body: markedBody }),
    },
    options?.retryDelaysMs,
  );
  if (!res.ok) throw new Error(`Failed to post comment: ${res.status}`);
}

export async function postPRReview(repo, prNumber, body, event, comments, token, options = {}) {
  const markedBody = `${HEADER}${body}`;
  const apiBase = options?.apiBaseUrl || GITHUB_API;
  const payload = {
    body: markedBody,
    event,
    comments: comments || [],
    ...(options?.commitId ? { commit_id: options.commitId } : {}),
  };

  const res = await githubFetch(
    `${apiBase}/repos/${repo}/pulls/${prNumber}/reviews`,
    {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify(payload),
    },
    options?.retryDelaysMs,
  );
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Failed to post PR review: ${res.status} ${errBody}`);
  }
}
