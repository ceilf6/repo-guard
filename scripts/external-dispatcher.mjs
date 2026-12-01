// @ts-check
import { listIssueComments, searchIssuesAndPullRequests } from './github-api.mjs';
import { buildPRReview } from './pr-reviewer.mjs';
import {
  buildExternalDispatcherConfig,
  candidateFromSearchItem,
  publishExternalPRReviewIfCurrent,
  runExternalDispatchLoop,
  validateExternalDispatcherConfig,
} from './external-dispatcher-logic.mjs';

const config = buildExternalDispatcherConfig(process.env);

async function main() {
  const configErrors = validateExternalDispatcherConfig(config);
  if (configErrors.length > 0) {
    throw new Error(configErrors.join('; '));
  }

  const items = await searchIssuesAndPullRequests(config.searchQuery, config.githubToken, {
    perPage: config.searchLimit,
  });
  const candidates = uniqueCandidates(items.map(candidateFromSearchItem).filter(Boolean));

  console.log(`Found ${candidates.length} candidate PRs for external Repo Guard dispatch.`);

  const { attempted, posted } = await runExternalDispatchLoop(candidates, config, {
    listIssueComments,
    buildPRReview,
    publishExternalPRReviewIfCurrent,
  });

  console.log(`External Repo Guard dispatch posted ${posted} comment(s) across ${attempted} review attempt(s).`);
}

function uniqueCandidates(candidates) {
  const seen = new Set();
  const unique = [];
  for (const candidate of candidates) {
    const key = `${candidate.repo}#${candidate.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

main().catch((err) => {
  console.error('External Repo Guard dispatcher failed:', err.message);
  process.exit(1);
});
