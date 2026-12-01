// @ts-check
import { completeReview } from './review-engine.mjs';
import {
  fetchPRCompareDiff,
  fetchPRInfo,
  fetchPRLinkedIssues,
  postComment,
  postPRReview,
} from './github-api.mjs';
import { loadSystemPrompt, buildPRUserMessage } from './prompts.mjs';
import { PR_REVIEW_RESPONSE_FORMAT } from './review-contracts.mjs';
import {
  extractInlineComments,
  extractRecommendation,
  isValidCommitSha,
  mapRecommendationToEvent,
  normalizeReviewResponse,
  stripThinkingBlocks,
} from './review-logic.mjs';

export async function buildPRReview(config) {
  const expectedHeadSha = String(config.headSha || '').trim().toLowerCase();
  if (expectedHeadSha && !isValidCommitSha(expectedHeadSha)) {
    throw new Error(`Invalid expected PR head commit SHA: ${config.headSha}`);
  }

  const prInfo = await fetchPRInfo(config.repo, config.prNumber, config.githubToken);
  if (!isValidCommitSha(prInfo.baseSha)) {
    throw new Error(`Invalid or missing PR base commit SHA: ${prInfo.baseSha || '(empty)'}`);
  }
  if (!isValidCommitSha(prInfo.headSha)) {
    throw new Error(`Invalid or missing PR head commit SHA: ${prInfo.headSha || '(empty)'}`);
  }

  if (expectedHeadSha && prInfo.headSha.toLowerCase() !== expectedHeadSha) {
    return {
      stale: true,
      reviewedHeadSha: expectedHeadSha,
      currentHeadSha: prInfo.headSha,
      prInfo,
    };
  }

  const reviewedHeadSha = expectedHeadSha || prInfo.headSha.toLowerCase();
  const baseSha = prInfo.baseSha.toLowerCase();

  const [files, linkedIssueContext] = await Promise.all([
    fetchPRCompareDiff(config.repo, baseSha, reviewedHeadSha, config.githubToken),
    fetchPRLinkedIssues(config.repo, config.prNumber, prInfo, config.githubToken),
  ]);

  if (prInfo.changedFiles > files.length) {
    console.warn(
      `Compare API 返回 ${files.length}/${prInfo.changedFiles} 个文件（单次上限 300），其余文件未纳入本次 diff。`,
    );
  }

  const extra = [config.extraInstructions, config.userPrompt].filter(Boolean).join('\n');
  const systemPrompt = loadSystemPrompt('pr', extra);
  const userMessage = buildPRUserMessage(prInfo, files, linkedIssueContext);

  const messages = [{ role: 'user', content: userMessage }];
  if (config.userPrompt) {
    messages.push({ role: 'user', content: `用户请求: ${config.userPrompt}` });
  }

  const rawResponse = await completeReview({
    engine: config.engine,
    provider: config.provider,
    model: config.model,
    claudeModel: config.claudeModel,
    codexModel: config.codexModel,
    agyModel: config.agyModel,
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    structuredOutputMode: config.structuredOutput,
    providerOrder: config.providerOrder,
    responseFormat: PR_REVIEW_RESPONSE_FORMAT,
    system: systemPrompt,
    messages,
    workspace: config.workspace,
  });
  const response = normalizeReviewResponse(stripThinkingBlocks(rawResponse), { type: 'pr', title: prInfo.title });

  const recommendation = extractRecommendation(response);
  let event = mapRecommendationToEvent(recommendation);
  if (event === 'APPROVE' && Number.isFinite(prInfo.changedFiles) && prInfo.changedFiles > files.length) {
    event = 'COMMENT';
  }
  const inlineComments = extractInlineComments(response, files);

  return {
    stale: false,
    reviewedHeadSha,
    response,
    recommendation,
    event,
    inlineComments,
    prInfo,
    files,
    linkedIssueContext,
  };
}

export async function publishPRReviewIfCurrent(review, config, deps = {}) {
  const {
    fetchPRInfo: fetchPRInfoFn = fetchPRInfo,
    postPRReview: postPRReviewFn = postPRReview,
    postComment: postCommentFn = postComment,
    logger = console,
  } = deps;

  const notifyStaleSkip = async (reason, currentHeadSha) => {
    const resolvedCurrent = currentHeadSha || 'unknown';
    logger.warn(
      `::warning::PR #${config.prNumber} 当前 HEAD 已推进为 ${resolvedCurrent}（目标提交 ${review.reviewedHeadSha}），跳过过期评审 (${reason})。若每次 PR 评审均被跳过，请确认 checkout 显式检出了 pull_request.head.sha 或 refs/pull/<n>/head，而非默认的 refs/pull/<n>/merge 合并提交。`,
    );
    if (config.eventName === 'issue_comment') {
      try {
        await postCommentFn(
          config.repo,
          config.prNumber,
          `PR 当前 HEAD 已从 \`${review.reviewedHeadSha}\` 更新为 \`${resolvedCurrent}\`，本次针对旧提交的评论触发评审已跳过（未包含任何旧提交评审结论）。如需评审最新提交，请重新发表评论触发或查看最新推送自动触发的评审。`,
          config.githubToken,
        );
      } catch (commentErr) {
        logger.warn(`发送评论触发过期提示失败（${commentErr.message}），忽略。`);
      }
    }
    return { published: false, reason, currentHeadSha: currentHeadSha || '' };
  };

  if (review.stale) {
    return await notifyStaleSkip('stale_before_review', review.currentHeadSha);
  }

  const latest = await fetchPRInfoFn(config.repo, config.prNumber, config.githubToken);
  if (!latest?.headSha || latest.headSha.toLowerCase() !== review.reviewedHeadSha.toLowerCase()) {
    return await notifyStaleSkip('stale_before_publish', latest?.headSha);
  }

  try {
    await postPRReviewFn(
      config.repo,
      config.prNumber,
      review.response,
      review.event,
      review.inlineComments,
      config.githubToken,
      { commitId: review.reviewedHeadSha },
    );
    return { published: true, mode: 'review' };
  } catch (err) {
    let latestAfterErr;
    try {
      latestAfterErr = await fetchPRInfoFn(config.repo, config.prNumber, config.githubToken);
    } catch (verifyErr) {
      logger.warn(
        `PR 评审发布失败（${err.message}），且二次复核 PR HEAD 失败（${verifyErr.message}），拒绝盲目降级为普通评论。`,
      );
      throw err;
    }

    if (!latestAfterErr?.headSha || latestAfterErr.headSha.toLowerCase() !== review.reviewedHeadSha.toLowerCase()) {
      return await notifyStaleSkip('stale_after_review_error', latestAfterErr?.headSha);
    }

    logger.warn(`PR 评审发布失败（${err.message}），已确认 HEAD 仍为 ${review.reviewedHeadSha}，降级为普通评论...`);
    await postCommentFn(
      config.repo,
      config.prNumber,
      `> 评审提交: \`${review.reviewedHeadSha}\`\n\n${review.response}`,
      config.githubToken,
    );
    return { published: true, mode: 'comment_fallback' };
  }
}
