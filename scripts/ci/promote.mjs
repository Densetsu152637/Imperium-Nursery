import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_PR_PREPARE_ATTEMPTS = 6
const PR_PREPARE_DELAY_MS = 5_000
const MAX_CI_POLL_ATTEMPTS = 180
const CI_POLL_DELAY_MS = 60_000
const WORKFLOW_RUNS_PER_PAGE = 100
const MAX_WORKFLOW_RUN_PAGES = 1_000

/**
 * Verifies that the privileged promotion entry point came from the trusted main checkout.
 * @param {{ref: string, helperPath: string, helperExists: boolean}} source Checkout identity and helper presence.
 * @throws {PromotionError} When main is not the source or its helper is missing.
 */
export function validateTrustedMainExecution({ ref, helperPath, helperExists }) {
  if (ref !== 'refs/heads/main') fail('untrusted_helper', 'Promotion must execute from trusted refs/heads/main.')
  const normalizedPath = typeof helperPath === 'string' ? helperPath.replaceAll('\\', '/') : ''
  if (helperExists !== true || !normalizedPath.endsWith('/trusted/scripts/ci/promote.mjs')) {
    fail('trusted_helper_missing', 'The trusted main promotion helper is missing from the checkout.')
  }
}
export class PromotionError extends Error {
  /** Creates a stable, non-sensitive promotion guard error for callers and tests. */
  constructor(code, message) {
    super(message)
    this.name = 'PromotionError'
    this.code = code
  }
}

const fail = (code, message) => { throw new PromotionError(code, message) }
const fullName = (value) => typeof value === 'string' ? value.toLowerCase() : ''
const sameRepository = (actual, expected) => fullName(actual) === fullName(expected)
const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value)
const isWorkflowPath = (path, expected, branch) => path === expected || path === `${expected}@refs/heads/${branch}`
const isCanonicalPromotionTitle = (title) => typeof title === 'string' &&
  /^promotion proof pr=[1-9][0-9]* head=[0-9a-f]{40} base=[0-9a-f]{40} merge=[0-9a-f]{40} tree=[0-9a-f]{40}$/.test(title)
const result = (status, extra = {}) => ({ status, ...extra })

const collectCountedPages = async (fetchPage, collectionKey, identityKey, label, errorCode) => {
  let totalCount
  const items = []
  const seenIds = new Set()
  for (let page = 1; page <= MAX_WORKFLOW_RUN_PAGES; page += 1) {
    const response = await fetchPage(page)
    const pageItems = response?.[collectionKey]
    if (!response || !Number.isSafeInteger(response.total_count) || response.total_count < 0 || !Array.isArray(pageItems)) {
      fail(errorCode, `${label} page ${page} has a malformed response.`)
    }
    if (totalCount === undefined) totalCount = response.total_count
    else if (response.total_count !== totalCount) fail(errorCode, `${label} count changed during pagination.`)
    const pageCount = Math.ceil(totalCount / WORKFLOW_RUNS_PER_PAGE)
    if (pageCount > MAX_WORKFLOW_RUN_PAGES) fail(errorCode, `${label} listing exceeds the bounded pagination limit.`)
    if (page > pageCount) {
      if (pageItems.length !== 0) fail(errorCode, `${label} page ${page} contains items beyond total_count.`)
      return items
    }
    const expectedLength = Math.min(WORKFLOW_RUNS_PER_PAGE, totalCount - items.length)
    if (pageItems.length !== expectedLength) fail(errorCode, `${label} page ${page} is incomplete.`)
    for (const item of pageItems) {
      const id = item?.[identityKey]
      if (!Number.isSafeInteger(id) || id < 1 || seenIds.has(id)) {
        fail(errorCode, `${label} page ${page} has a malformed or duplicate item identity.`)
      }
      seenIds.add(id)
      items.push(item)
    }
  }
  fail(errorCode, `${label} pagination did not terminate within its bound.`)
}

/**
 * Collects every page from GitHub's workflow-run listing and rejects partial or unstable responses.
 * @param {(page: number) => Promise<{total_count: number, workflow_runs: Array<object>}>} fetchPage Page loader for the same filtered query.
 * @returns {Promise<Array<object>>} Complete workflow run result, in API page order.
 */
export const collectWorkflowRunPages = (fetchPage) =>
  collectCountedPages(fetchPage, 'workflow_runs', 'id', 'Workflow run', 'run_listing_incomplete')

export const collectWorkflowJobPages = (fetchPage) =>
  collectCountedPages(fetchPage, 'jobs', 'id', 'Workflow job', 'job_listing_incomplete')

const parseGithubLinkHeader = (header, page) => {
  if (!header) return { hasNext: false, lastPage: null }
  const relations = new Map()
  for (const entry of header.split(/,\s*(?=<)/)) {
    const match = entry.match(/^<([^>]+)>;\s*rel="([^"]+)"$/)
    if (!match) fail('pull_request_listing_incomplete', 'Open pull-request pagination link is malformed.')
    const target = new URL(match[1])
    const targetPage = Number(target.searchParams.get('page') ?? '1')
    if (!Number.isSafeInteger(targetPage) || targetPage < 1 || relations.has(match[2])) {
      fail('pull_request_listing_incomplete', 'Open pull-request pagination link has an invalid page relation.')
    }
    relations.set(match[2], targetPage)
  }
  const nextPage = relations.get('next')
  const lastPage = relations.get('last') ?? null
  if (nextPage !== undefined && nextPage !== page + 1) {
    fail('pull_request_listing_incomplete', 'Open pull-request pagination skipped a page.')
  }
  return { hasNext: nextPage !== undefined, lastPage }
}

export async function collectOpenPullRequestPages(fetchPage) {
  const pullRequests = []
  const seenNumbers = new Set()
  let knownLastPage
  for (let page = 1; page <= MAX_WORKFLOW_RUN_PAGES; page += 1) {
    const response = await fetchPage(page)
    if (!response || !Array.isArray(response.items) || typeof response.hasNext !== 'boolean' ||
        (response.lastPage !== null && (!Number.isSafeInteger(response.lastPage) || response.lastPage < 1))) {
      fail('pull_request_listing_incomplete', `Open pull-request page ${page} has a malformed response.`)
    }
    if (response.lastPage !== null) {
      if (response.lastPage > MAX_WORKFLOW_RUN_PAGES) {
        fail('pull_request_listing_incomplete', 'Open pull-request listing exceeds the bounded pagination limit.')
      }
      if (knownLastPage !== undefined && response.lastPage !== knownLastPage) {
        fail('pull_request_listing_incomplete', 'Open pull-request page count changed during pagination.')
      }
      knownLastPage = response.lastPage
    }
    if (knownLastPage !== undefined && page > knownLastPage) {
      if (response.items.length !== 0 || response.hasNext) {
        fail('pull_request_listing_incomplete', `Open pull-request page ${page} contains items beyond the last page.`)
      }
      return pullRequests
    }
    if (response.hasNext) {
      if (response.items.length !== WORKFLOW_RUNS_PER_PAGE ||
          (knownLastPage !== undefined && page >= knownLastPage)) {
        fail('pull_request_listing_incomplete', `Open pull-request page ${page} is inconsistent with its next link.`)
      }
    } else if (response.items.length === WORKFLOW_RUNS_PER_PAGE && knownLastPage !== page) {
      fail('pull_request_listing_incomplete', `Open pull-request page ${page} has no complete last-page marker.`)
    } else if (knownLastPage !== undefined && knownLastPage !== page) {
      fail('pull_request_listing_incomplete', 'Open pull-request pagination ended before its reported last page.')
    }
    for (const pullRequest of response.items) {
      if (!Number.isSafeInteger(pullRequest?.number) || pullRequest.number < 1 || seenNumbers.has(pullRequest.number)) {
        fail('pull_request_listing_incomplete', `Open pull-request page ${page} has a malformed or duplicate PR identity.`)
      }
      seenNumbers.add(pullRequest.number)
      pullRequests.push(pullRequest)
    }
    if (!response.hasNext) return pullRequests
  }
  fail('pull_request_listing_incomplete', 'Open pull-request pagination did not terminate within its bound.')
}

const validateSourcePr = (number, pr, repository, config) => {
  if (!Number.isSafeInteger(number) || number < 1) {
    fail('invalid_signal', 'The promotion signal must include a positive source pull-request number.')
  }
  if (!pr || pr.number !== number) fail('live_pr_mismatch', 'The live source pull request does not match the signal number.')
  if (!sameRepository(pr.head?.repo?.full_name, repository) || !sameRepository(pr.base?.repo?.full_name, repository)) {
    fail('foreign_repository', 'Promotion accepts only pull requests whose head and base are in this repository.')
  }
  if (!pr.merged || !pr.merged_at || pr.state !== 'closed' || pr.base?.ref !== config.experimentalBranch) {
    fail('not_merged', 'Only a merged pull request into the experimental branch can start promotion.')
  }
  if (!isSha(pr.merge_commit_sha) || !Number.isFinite(Date.parse(pr.created_at))) {
    fail('invalid_event', 'The merged source pull request has no valid merge commit identity.')
  }
  return pr
}

const assertPromotionPullRequest = (pr, repository, config, headSha, baseSha) => {
  if (!pr || pr.state !== 'open' || pr.draft || pr.merged) {
    fail(pr?.draft ? 'draft' : 'stale_candidate', 'The promotion pull request is not an open, ready pull request.')
  }
  if (!sameRepository(pr.head?.repo?.full_name, repository) || !sameRepository(pr.base?.repo?.full_name, repository)) {
    fail('fork', 'The promotion pull request must use branches in this repository.')
  }
  if (pr.head.ref !== config.experimentalBranch) fail('wrong_head', 'The promotion pull request head is not experimental.')
  if (pr.base.ref !== config.defaultBranch) fail('wrong_base', 'The promotion pull request base is not main.')
  if (pr.head.sha !== headSha || pr.base.sha !== baseSha) {
    fail('stale_candidate', 'The promotion pull request head or base changed during validation.')
  }
  if (pr.mergeable === false) fail('stale_candidate', 'The promotion pull request is not mergeable.')
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) fail('stale_candidate', 'Promotion pull request number is invalid.')
}

const getPreparedPromotionPr = async (number, repository, config, headSha, baseSha, deps) => {
  for (let attempt = 0; attempt < MAX_PR_PREPARE_ATTEMPTS; attempt += 1) {
    const pr = await deps.github.getPullRequest(number)
    assertPromotionPullRequest(pr, repository, config, headSha, baseSha)
    if (isSha(pr.merge_commit_sha) && pr.mergeable === true) return pr
    await deps.sleep(PR_PREPARE_DELAY_MS)
  }
  fail('no_merge_candidate', 'GitHub did not prepare a merge candidate within the bounded wait.')
}

const proofJobName = (inputs, config) =>
  `${config.promotionProofPrefix} pr=${inputs.promotion_pr} head=${inputs.promotion_head} base=${inputs.promotion_base} merge=${inputs.promotion_merge_sha} tree=${inputs.promotion_tree}`

const requireSuccessfulJob = (jobs, name, missingCode, failedCode) => {
  const matches = jobs.filter((job) => job.name === name)
  if (matches.length !== 1) fail(missingCode, `Expected one CI job named ${name}; found ${matches.length}.`)
  if (matches[0].status !== 'completed' || matches[0].conclusion !== 'success') {
    fail(failedCode, `CI job ${name} did not complete successfully.`)
  }
}

const verifyRun = async (run, inputs, expectedSourceSha, config, deps, jobs = undefined) => {
  const expectedProof = proofJobName(inputs, config)
  if (!isWorkflowPath(run.path, config.ciWorkflow.path, config.defaultBranch) || run.event !== 'workflow_dispatch' ||
      run.head_branch !== config.defaultBranch || run.head_sha !== expectedSourceSha) {
    return { candidate: false, successful: false }
  }
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !isCanonicalPromotionTitle(run.display_title)) {
    fail('proof_missing', `CI run ${run.id} is missing a valid attempt or canonical promotion tuple title.`)
  }
  if (run.display_title !== expectedProof) return { candidate: false, successful: false }
  const liveJobs = jobs ?? await deps.github.getWorkflowRunJobs(run.id)
  const proofs = liveJobs.filter((job) => job.name === expectedProof)
  if (proofs.length > 1) fail('duplicate_promotion', `CI run ${run.id} has duplicate promotion proof jobs.`)
  if (proofs.length === 0) return { candidate: false, successful: false }
  if (run.status !== 'completed') return { candidate: true, successful: false }
  requireSuccessfulJob(liveJobs, expectedProof, 'proof_missing', 'proof_failed')
  requireSuccessfulJob(liveJobs, config.gateJobName, 'proof_missing', 'proof_failed')
  for (const name of config.requiredJobNames) requireSuccessfulJob(liveJobs, name, 'proof_missing', 'proof_failed')
  if (!proofs[0].check_run_url) fail('proof_missing', 'The promotion proof has no live check-run identity.')
  const check = await deps.github.getCheckRun(proofs[0].check_run_url)
  if (check.name !== expectedProof || check.status !== 'completed' || check.conclusion !== 'success') {
    fail('proof_failed', 'The exact promotion proof check is missing or not successful.')
  }
  if (run.conclusion !== 'success') fail('run_failed', `CI workflow run ${run.id} did not complete successfully.`)
  return { candidate: true, successful: true }
}
const findExactRunIdentities = async (runs, inputs, expectedSourceSha, config, deps) => {
  const latestAttempts = new Map()
  for (const run of runs) {
    const prior = latestAttempts.get(run.id)
    if (!prior || run.run_attempt > prior.run_attempt) latestAttempts.set(run.id, run)
  }
  const expectedProof = proofJobName(inputs, config)
  const identities = []
  for (const run of latestAttempts.values()) {
    if (!isWorkflowPath(run.path, config.ciWorkflow.path, config.defaultBranch) ||
        run.event !== 'workflow_dispatch' || run.head_branch !== config.defaultBranch || run.head_sha !== expectedSourceSha) continue
    if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
      fail('proof_missing', `CI run ${run.id} is missing a valid run attempt.`)
    }
    if (!isCanonicalPromotionTitle(run.display_title)) {
      fail('proof_missing', `CI run ${run.id} is missing a valid canonical promotion tuple title.`)
    }
    const jobs = await deps.github.getWorkflowRunJobs(run.id)
    const exactProofs = jobs.filter((job) => job.name === expectedProof)
    if (exactProofs.length > 1) fail('duplicate_promotion', `CI run ${run.id} has duplicate promotion proof jobs.`)
    // display_title identifies an interrupted run; it never substitutes for verifyRun's live proof check.
    if (run.display_title === expectedProof) identities.push(run)
    else if (exactProofs.length === 1) fail('proof_failed', `CI run ${run.id} proof job disagrees with its canonical tuple title.`)
  }
  if (identities.length > 1) fail('duplicate_promotion', 'More than one exact CI run identity exists for this promotion.')
  return identities
}
const findProofRun = async (dispatchTime, inputs, expectedSourceSha, config, deps) => {
  // GitHub timestamps are second-granular; admit the full dispatch second, then verify the exact tuple below.
  const admissionFloor = Math.floor(dispatchTime / 1000) * 1000
  for (let poll = 0; poll < MAX_CI_POLL_ATTEMPTS; poll += 1) {
    const runs = await deps.github.listWorkflowRuns({
      workflow: config.ciWorkflow.file,
      event: 'workflow_dispatch',
      branch: config.defaultBranch,
      createdAfter: new Date(admissionFloor).toISOString(),
    })
    const exactRuns = await findExactRunIdentities(runs, inputs, expectedSourceSha, config, deps)
    const candidates = []
    for (const run of exactRuns) {
      const startedAt = Date.parse(run.run_started_at ?? run.created_at ?? '')
      if (!Number.isFinite(startedAt) || startedAt < admissionFloor) continue
      const verified = await verifyRun(run, inputs, expectedSourceSha, config, deps)
      if (verified.candidate) candidates.push({ run, successful: verified.successful })
    }
    if (candidates.length === 1 && candidates[0].successful) return candidates[0].run
    await deps.sleep(CI_POLL_DELAY_MS)
  }
  fail('run_timeout', 'No exact successful main CI proof arrived before the bounded wait expired.')
}
/**
 * Promotes one exact experimental candidate after a validated full CI dispatch.
 * @param {object} event A normalized closed, merged source pull-request event.
 * @param {object} deps Repository-specific config, provider methods, clock and sleeper.
 * @returns {Promise<{status: string, pr: number|null, runId: number|null, mergeSha: string|null}>}
 * @throws {PromotionError} When source identity, candidate freshness or CI evidence is unsafe.
 */
export async function runPromotion(sourcePrNumber, deps) {
  const config = deps.config
  if (!config?.experimentalBranch || !config?.defaultBranch || !config?.ciWorkflow?.file ||
      !config?.ciWorkflow?.path || !config?.gateJobName || !config?.promotionProofPrefix ||
      !Array.isArray(config.requiredJobNames) || config.requiredJobNames.length === 0) {
    fail('invalid_config', 'Promotion requires explicit branch, workflow, gate and proof names.')
  }
  if (!Number.isSafeInteger(sourcePrNumber) || sourcePrNumber < 1) {
    fail('invalid_signal', 'The promotion signal must include a positive source pull-request number.')
  }
  const repository = deps.repository
  const sourcePr = validateSourcePr(sourcePrNumber,
    await deps.github.getPullRequest(sourcePrNumber), repository, config)
  const current = await deps.github.getBranchHeads()
  if (!isSha(current[config.experimentalBranch]) || !isSha(current[config.defaultBranch])) {
    fail('stale_candidate', 'Could not read current branch heads.')
  }
  if (current[config.experimentalBranch] !== sourcePr.merge_commit_sha) {
    return result('stale', { reason: 'experimental advanced after the source pull request merged.' })
  }

  let candidates = await deps.github.listOpenPullRequests({ head: config.experimentalBranch, base: config.defaultBranch })
  if (candidates.length > 1) fail('duplicate_promotion', 'More than one open experimental-to-main pull request exists.')

  const [experimentalCommit, mainCommit] = await Promise.all([
    deps.github.getCommit(current[config.experimentalBranch]),
    deps.github.getCommit(current[config.defaultBranch]),
  ])
  if (experimentalCommit.tree?.sha === mainCommit.tree?.sha) {
    return result('no_change', { pr: null, runId: null, mergeSha: null })
  }

  let pr = candidates[0]
  if (!pr) {
    try {
      pr = await deps.github.createPullRequest({
        head: config.experimentalBranch,
        base: config.defaultBranch,
        title: '[CI-NURSERY-PROMOTE] Promote experimental to main',
        body: 'This repository-owned pull request synchronizes the tested experimental branch into main. The promotion workflow validates the exact merge candidate through full main CI before merging through repository protections.',
      })
    } catch (error) {
      candidates = await deps.github.listOpenPullRequests({ head: config.experimentalBranch, base: config.defaultBranch })
      if (candidates.length !== 1) throw error
      pr = candidates[0]
    }
  }

  const firstPr = await getPreparedPromotionPr(pr.number, repository, config,
    current[config.experimentalBranch], current[config.defaultBranch], deps)
  const candidate = await deps.github.getCommit(firstPr.merge_commit_sha)
  const inputs = {
    promotion_pr: String(firstPr.number),
    promotion_head: firstPr.head.sha,
    promotion_base: firstPr.base.sha,
    promotion_merge_sha: firstPr.merge_commit_sha,
    promotion_tree: candidate.tree?.sha ?? '',
  }
  if (!isSha(inputs.promotion_merge_sha) || !isSha(inputs.promotion_tree)) {
    fail('no_merge_candidate', 'GitHub did not provide the exact promotion merge commit and tree.')
  }

  const priorRuns = await deps.github.listWorkflowRuns({
    workflow: config.ciWorkflow.file,
    event: 'workflow_dispatch',
    branch: config.defaultBranch,
    createdAfter: sourcePr.created_at,
  })
  const priorProofRuns = await findExactRunIdentities(priorRuns, inputs, inputs.promotion_base, config, deps)
  let proofRun
  if (priorProofRuns.length === 1) {
    proofRun = await findProofRun(Date.parse(sourcePr.created_at), inputs, inputs.promotion_base, config, deps)
  } else {
    const dispatchTime = deps.now()
    await deps.github.dispatchWorkflow({ workflow: config.ciWorkflow.file, ref: config.defaultBranch, inputs })
    proofRun = await findProofRun(dispatchTime, inputs, inputs.promotion_base, config, deps)
  }

  const latestBranches = await deps.github.getBranchHeads()
  const latestPr = await getPreparedPromotionPr(firstPr.number, repository, config,
    current[config.experimentalBranch], current[config.defaultBranch], deps)
  const latestCandidate = await deps.github.getCommit(latestPr.merge_commit_sha)
  if (latestBranches[config.experimentalBranch] !== current[config.experimentalBranch] ||
      latestBranches[config.defaultBranch] !== current[config.defaultBranch] ||
      latestPr.merge_commit_sha !== inputs.promotion_merge_sha || latestCandidate.tree?.sha !== inputs.promotion_tree) {
    fail('merge_race', 'A branch or merge-candidate change invalidated the successful CI proof.')
  }
  const latestProofRun = await deps.github.getWorkflowRun(proofRun.id)
  if (!(await verifyRun(latestProofRun, inputs, inputs.promotion_base, config, deps)).successful) {
    fail('proof_missing', 'The exact CI proof is no longer available on the current run attempt.')
  }
  const merge = await deps.github.mergePullRequest(firstPr.number, { sha: firstPr.head.sha, method: 'merge' })
  return result('merged', {
    pr: firstPr.number,
    runId: proofRun.id,
    mergeSha: merge.sha,
    candidate: {
      pr: firstPr.number,
      head: inputs.promotion_head,
      base: inputs.promotion_base,
      merge: inputs.promotion_merge_sha,
      tree: inputs.promotion_tree,
    },
  })
}

const apiClient = ({ repository, token, apiUrl, config }) => {
  const root = `${apiUrl}/repos/${repository}`
  const requestWithHeaders = async (path, options = {}) => {
    const response = await fetch(`${root}${path}`, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    })
    if (!response.ok) {
      const detail = await response.text()
      throw new Error(`GitHub API ${options.method ?? 'GET'} ${path} returned ${response.status}: ${detail.slice(0, 500)}`)
    }
    return { body: response.status === 204 ? null : await response.json(), headers: response.headers }
  }
  const request = async (path, options = {}) => (await requestWithHeaders(path, options)).body
  return {
    async getBranchHeads() {
      const [experimental, main] = await Promise.all([
        request(`/branches/${encodeURIComponent(config.experimentalBranch)}`),
        request(`/branches/${encodeURIComponent(config.defaultBranch)}`),
      ])
      return { [config.experimentalBranch]: experimental.commit.sha, [config.defaultBranch]: main.commit.sha }
    },
    getCommit: (sha) => request(`/commits/${encodeURIComponent(sha)}`),
    async listOpenPullRequests({ head, base }) {
      const owner = repository.split('/')[0]
      return collectOpenPullRequestPages(async (page) => {
        const query = new URLSearchParams({
          state: 'open', head: `${owner}:${head}`, base,
          per_page: String(WORKFLOW_RUNS_PER_PAGE), page: String(page),
        })
        const response = await requestWithHeaders(`/pulls?${query}`)
        const pagination = parseGithubLinkHeader(response.headers.get('link'), page)
        return { items: response.body, ...pagination }
      })
    },
    getPullRequest: (number) => request(`/pulls/${number}`),
    createPullRequest: (body) => request('/pulls', { method: 'POST', body: JSON.stringify(body) }),
    dispatchWorkflow: ({ workflow, ref, inputs }) => request(`/actions/workflows/${workflow}/dispatches`, {
      method: 'POST', body: JSON.stringify({ ref, inputs }),
    }),
    async listWorkflowRuns({ workflow, event, branch, createdAfter }) {
      return collectWorkflowRunPages(async (page) => {
        const query = new URLSearchParams({
          event, branch, created: `>=${createdAfter}`,
          per_page: String(WORKFLOW_RUNS_PER_PAGE), page: String(page),
        })
        return request(`/actions/workflows/${workflow}/runs?${query}`)
      })
    },
    async getWorkflowRunJobs(id) {
      return collectWorkflowJobPages(async (page) => {
        const query = new URLSearchParams({ per_page: String(WORKFLOW_RUNS_PER_PAGE), page: String(page) })
        return request(`/actions/runs/${id}/jobs?${query}`)
      })
    },
    getWorkflowRun: (id) => request(`/actions/runs/${id}`),
    async getCheckRun(url) {
      if (typeof url !== 'string' || !url.startsWith(`${root}/`)) throw new Error('Unexpected check-run URL.')
      return request(url.slice(root.length))
    },
    async mergePullRequest(number, { sha, method }) {
      return request(`/pulls/${number}/merge`, { method: 'PUT', body: JSON.stringify({ sha, merge_method: method }) })
    },
  }
}

async function main() {
  validateTrustedMainExecution({ ref: process.env.PROMOTION_TRUSTED_MAIN_REF, helperPath: fileURLToPath(import.meta.url), helperExists: true })
  const repository = process.env.GITHUB_REPOSITORY
  const eventPath = process.env.GITHUB_EVENT_PATH
  const token = process.env.GITHUB_TOKEN
  if (!repository || !eventPath || !token) throw new Error('Promotion requires GITHUB_REPOSITORY, GITHUB_EVENT_PATH and GITHUB_TOKEN.')
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('Promotion writer requires workflow_dispatch from trusted main.')
  const payload = JSON.parse(await readFile(eventPath, 'utf8'))
  const sourcePrText = payload.inputs?.source_pr
  if (typeof sourcePrText !== 'string' || !/^[1-9][0-9]*$/.test(sourcePrText)) {
    throw new PromotionError('invalid_signal', 'The promotion signal must include a positive source pull-request number.')
  }
  const sourcePrNumber = Number(sourcePrText)
  if (!Number.isSafeInteger(sourcePrNumber)) throw new PromotionError('invalid_signal', 'The promotion signal number is outside the safe range.')
  const config = {
    experimentalBranch: 'experimental',
    defaultBranch: 'main',
    ciWorkflow: { file: 'ci.yml', path: '.github/workflows/ci.yml' },
    gateJobName: 'CI gate',
    promotionProofPrefix: 'promotion proof',
    requiredJobNames: [
      'Plugins (validate and hook tests)',
      'Pet Hatchery (Python tests)',
      'Windows promotion contract tests',
    ],
  }
  const output = await runPromotion(sourcePrNumber, {
    repository,
    config,
    github: apiClient({ repository, token, apiUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com', config }),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  })
  console.info(JSON.stringify(output))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`${error.code ?? 'promotion_error'}: ${error.message}`)
    process.exitCode = 1
  })
}
