import assert from 'node:assert/strict';
import test from 'node:test';

import { collectOpenPullRequestPages, collectWorkflowJobPages, collectWorkflowRunPages, runPromotion, validateTrustedMainExecution } from './promote.mjs';

const repo = 'Densetsu152637/Imperium-Nursery';
const head = '1111111111111111111111111111111111111111';
const base = '2222222222222222222222222222222222222222';
const merge = '3333333333333333333333333333333333333333';
const alternateMerge = '8888888888888888888888888888888888888888';
const tree = '4444444444444444444444444444444444444444';
const experimentalTip = '5555555555555555555555555555555555555555';
const experimentalTree = '6666666666666666666666666666666666666666';
const mainTree = '7777777777777777777777777777777777777777';
const runId = 73;

const sourcePr = (overrides = {}) => ({
  number: 17, state: 'closed', merged: true, merged_at: '2027-01-01T00:00:00Z', created_at: '2026-12-31T23:59:00Z',
  merge_commit_sha: experimentalTip,
  head: { ref: 'feature/topic', sha: head, repo: { full_name: repo } },
  base: { ref: 'experimental', sha: base, repo: { full_name: repo } },
  ...overrides,
});
const pr = (overrides = {}) => ({
  number: 42, state: 'open', draft: false, merged: false, mergeable: true,
  head: { ref: 'experimental', sha: experimentalTip, repo: { full_name: repo } },
  base: { ref: 'main', sha: base, repo: { full_name: repo } }, merge_commit_sha: merge,
  ...overrides,
});

const proofName = () => `promotion proof pr=42 head=${experimentalTip} base=${base} merge=${merge} tree=${tree}`;
const successfulJobs = () => [proofName(), 'CI gate', 'Plugins (validate and hook tests)', 'Pet Hatchery (Python tests)', 'Windows promotion contract tests'].map((name) => ({
  name, status: 'completed', conclusion: 'success',
  ...(name.startsWith('promotion proof') ? { check_run_url: 'check-proof-1' } : {}),
}));
const dispatchRun = (overrides = {}) => ({
  id: runId, head_sha: base, event: 'workflow_dispatch', branch: 'main', head_branch: 'main',
  created_at: '2027-01-01T00:00:02Z', run_started_at: '2027-01-01T00:00:02Z',
  status: 'completed', conclusion: 'success', path: '.github/workflows/ci.yml', run_attempt: 1,
  display_title: proofName(),
  ...overrides,
});

function fixture(overrides = {}) {
  const calls = [];
  const state = {
    repository: { full_name: repo, fork: false },
    branchMain: { name: 'main', sha: base },
    branchExperimental: { name: 'experimental', sha: experimentalTip },
    prs: [pr()], currentPr: pr(), sourcePr: sourcePr(), runs: [dispatchRun()], preexistingRuns: [], dispatched: false, jobs: successfulJobs(), jobsByRun: {},
    ...overrides,
  };
  const github = {
    async getBranchHeads() { calls.push(['getBranchHeads']); return { main: state.branchMain.sha, experimental: state.branchExperimental.sha }; },
    async listOpenPullRequests(...args) { calls.push(['listOpenPullRequests', ...args]); return state.prs; },
    async getPullRequest(...args) {
      calls.push(['getPullRequest', ...args]);
      return args[0] === state.sourcePr.number ? state.sourcePr : state.currentPr;
    },
    async getCommit(...args) {
      calls.push(['getCommit', ...args]);
      const commitTree = args[0] === merge || args[0] === alternateMerge ? tree : args[0] === experimentalTip ? experimentalTree : mainTree;
      return { sha: args[0], tree: { sha: commitTree } };
    },
    async createPullRequest(...args) {
      calls.push(['createPullRequest', ...args]);
      state.prs = [state.currentPr];
      return state.currentPr;
    },
    async dispatchWorkflow(...args) { calls.push(['dispatchWorkflow', ...args]); state.dispatched = true; return { status: 'dispatched' }; },
    async listWorkflowRuns(...args) { calls.push(['listWorkflowRuns', ...args]); return state.dispatched ? state.runs : state.preexistingRuns; },
    async getWorkflowRun(id) { calls.push(['getWorkflowRun', id]); return (state.dispatched ? state.runs : state.preexistingRuns).filter((run) => run.id === id).sort((a, b) => b.run_attempt - a.run_attempt)[0]; },
    async getWorkflowRunJobs(...args) { calls.push(['getWorkflowRunJobs', ...args]); return state.jobsByRun[args[0]] ?? state.jobs; },
    async getCheckRun(...args) {
      calls.push(['getCheckRun', ...args]);
      return { name: proofName(), status: 'completed', conclusion: 'success' };
    },
    async mergePullRequest(...args) {
      calls.push(['mergePullRequest', ...args]);
      state.prs = [];
      state.branchMain = { name: 'main', sha: experimentalTip };
      return { merged: true };
    },
  };
  const config = { experimentalBranch: 'experimental', defaultBranch: 'main', ciWorkflow: { file: 'ci.yml', path: '.github/workflows/ci.yml' }, gateJobName: 'CI gate', promotionProofPrefix: 'promotion proof', requiredJobNames: ['Plugins (validate and hook tests)', 'Pet Hatchery (Python tests)', 'Windows promotion contract tests'] };
  return { calls, state, deps: { repository: repo, config, github, now: () => Date.parse('2027-01-01T00:00:01Z'), sleep: async (ms) => calls.push(['sleep', ms]), log: () => {} } };
}

const run = (f, sourcePrNumber = f.state.sourcePr.number) => runPromotion(sourcePrNumber, f.deps);
const errorCode = (code) => (error) => error?.code === code;
const count = (calls, name) => calls.filter(([method]) => method === name).length;

test('promotion writer is bound to the trusted main helper', async (t) => {
  validateTrustedMainExecution({ ref: 'refs/heads/main', helperPath: '/workspace/trusted/scripts/ci/promote.mjs', helperExists: true });
  await t.test('experimental ref is rejected', () => assert.throws(() => validateTrustedMainExecution({ ref: 'refs/heads/experimental', helperPath: '/workspace/trusted/scripts/ci/promote.mjs', helperExists: true }), errorCode('untrusted_helper')));
  await t.test('missing main helper fails closed', () => assert.throws(() => validateTrustedMainExecution({ ref: 'refs/heads/main', helperPath: '/workspace/trusted/scripts/ci/promote.mjs', helperExists: false }), errorCode('trusted_helper_missing')));
});
test('workflow run pagination fails closed on incomplete pages', async () => {
  const page = (pageNumber) => pageNumber === 1
    ? { total_count: 101, workflow_runs: Array.from({ length: 100 }, (_, index) => dispatchRun({ id: 1000 + index })) }
    : { total_count: 101, workflow_runs: [] };
  await assert.rejects(collectWorkflowRunPages(page), errorCode('run_listing_incomplete'));
});
test('workflow run pagination rejects nonempty pages beyond total_count', async () => {
  const page = (pageNumber) => ({
    total_count: 100,
    workflow_runs: pageNumber === 1
      ? Array.from({ length: 100 }, (_, index) => dispatchRun({ id: 1000 + index }))
      : [dispatchRun({ id: 2000 })],
  });
  await assert.rejects(collectWorkflowRunPages(page), errorCode('run_listing_incomplete'));
});
test('workflow job pagination rejects inconsistent totals', async () => {
  const page = (pageNumber) => pageNumber === 1
    ? { total_count: 101, jobs: Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })) }
    : { total_count: 102, jobs: Array.from({ length: 2 }, (_, index) => ({ id: 101 + index })) };
  await assert.rejects(collectWorkflowJobPages(page), errorCode('job_listing_incomplete'));
});
test('a duplicate open promotion PR on page two blocks promotion', async () => {
  const pageOne = [pr(), ...Array.from({ length: 99 }, (_, index) => pr({ number: 1000 + index }))];
  const openPullRequests = await collectOpenPullRequestPages(async (pageNumber) => pageNumber === 1
    ? { items: pageOne, hasNext: true, lastPage: 2 }
    : { items: [pr({ number: 43 })], hasNext: false, lastPage: 2 });
  const f = fixture({ prs: openPullRequests });
  await assert.rejects(run(f), errorCode('duplicate_promotion'));
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});
test('a required workflow job on page two participates in proof validation', async () => {
  const firstPage = [
    { ...successfulJobs()[0], id: 1 },
    { ...successfulJobs()[1], id: 2 },
    { ...successfulJobs()[2], id: 3 },
    { ...successfulJobs()[3], id: 4 },
    ...Array.from({ length: 96 }, (_, index) => ({ id: 5 + index, name: `Optional job ${index}`, status: 'completed', conclusion: 'success' })),
  ];
  const secondPage = [{ ...successfulJobs()[4], id: 101 }];
  const jobs = await collectWorkflowJobPages(async (pageNumber) => pageNumber === 1
    ? { total_count: 101, jobs: firstPage }
    : pageNumber === 2
      ? { total_count: 101, jobs: secondPage }
      : { total_count: 101, jobs: [] });
  const f = fixture({ jobs });
  const outcome = await run(f);
  assert.equal(outcome.status, 'merged');
  assert.equal(count(f.calls, 'mergePullRequest'), 1);
});
test('a second exact-tuple run on page two blocks promotion', async () => {
  const irrelevantRuns = Array.from({ length: 99 }, (_, index) => dispatchRun({
    id: 1000 + index,
    display_title: `promotion proof pr=${100 + index} head=${head} base=${base} merge=${merge} tree=${tree}`,
  }));
  const pageRuns = await collectWorkflowRunPages(async (pageNumber) => pageNumber === 1
    ? { total_count: 101, workflow_runs: [dispatchRun(), ...irrelevantRuns] }
    : pageNumber === 2
      ? { total_count: 101, workflow_runs: [dispatchRun({ id: runId + 1 })] }
      : { total_count: 101, workflow_runs: [] });
  const jobsByRun = Object.fromEntries(irrelevantRuns.map((run) => [run.id, []]));
  jobsByRun[runId] = successfulJobs();
  jobsByRun[runId + 1] = successfulJobs();
  const f = fixture({
    preexistingRuns: pageRuns,
    jobsByRun,
  });
  await assert.rejects(run(f), errorCode('duplicate_promotion'));
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});
test('admit an exact candidate run started in the same dispatch second', async () => {
  const f = fixture({ runs: [dispatchRun({
    created_at: '2027-01-01T00:00:01.500Z',
    run_started_at: '2027-01-01T00:00:01.500Z',
  })] });
  f.deps.now = () => Date.parse('2027-01-01T00:00:01.250Z');
  const outcome = await run(f);
  assert.equal(outcome.status, 'merged');
  assert.deepEqual(outcome.candidate, { pr: 42, head: experimentalTip, base, merge, tree });
  const runQueries = f.calls.filter(([method]) => method === 'listWorkflowRuns').map(([, query]) => query);
  assert.equal(runQueries[0].createdAfter, f.state.sourcePr.created_at);
  assert.equal(runQueries.at(-1).createdAfter, '2027-01-01T00:00:01.000Z');
  assert.equal(runQueries.at(-1).branch, 'main');
});
test('reuses a unique prior exact-tuple run from the same second', async () => {
  const f = fixture({
    preexistingRuns: [dispatchRun({ id: runId - 1, created_at: '2027-01-01T00:00:01.250Z', run_started_at: '2027-01-01T00:00:01.250Z' })],
    runs: [dispatchRun({ created_at: '2027-01-01T00:00:01.500Z', run_started_at: '2027-01-01T00:00:01.500Z' })],
  });
  f.deps.now = () => Date.parse('2027-01-01T00:00:01.999Z');
  const outcome = await run(f);
  assert.equal(outcome.runId, runId - 1);
  assert.equal(count(f.calls, 'mergePullRequest'), 1);
});
test('valid source creates one exact main PR, dispatches full CI proof, and merges at the expected head', async () => {
  const f = fixture({ prs: [] });
  const outcome = await run(f);
  assert.deepEqual(outcome.candidate, { pr: 42, head: experimentalTip, base, merge, tree });
  assert.equal(count(f.calls, 'createPullRequest'), 1);
  assert.equal(count(f.calls, 'dispatchWorkflow'), 1);
  assert.deepEqual(f.calls.find(([method]) => method === 'dispatchWorkflow')[1], {
    workflow: 'ci.yml', ref: 'main',
    inputs: { promotion_pr: '42', promotion_head: experimentalTip, promotion_base: base, promotion_merge_sha: merge, promotion_tree: tree },
  });
  assert.deepEqual(f.calls.find(([method]) => method === 'mergePullRequest').slice(1), [42, { sha: experimentalTip, method: 'merge' }]);
});

test('no-change and an existing promotion are idempotent', async (t) => {
  await t.test('no change does not open, dispatch, or merge', async () => {
    const f = fixture({ branchMain: { name: 'main', sha: experimentalTip }, prs: [] });
    assert.deepEqual(await run(f), { status: 'no_change', pr: null, runId: null, mergeSha: null });
    assert.equal(count(f.calls, 'createPullRequest'), 0);
    assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
  await t.test('existing promotion is reused', async () => {
    const f = fixture();
    await run(f);
    assert.equal(count(f.calls, 'createPullRequest'), 0);
    assert.equal(count(f.calls, 'dispatchWorkflow'), 1);
    assert.equal(count(f.calls, 'mergePullRequest'), 1);
  });
  await t.test('replaying the same source signal does not create a second promotion', async () => {
    const f = fixture({ prs: [] });
    await run(f);
    await run(f);
    assert.equal(count(f.calls, 'createPullRequest'), 1);
    assert.equal(count(f.calls, 'dispatchWorkflow'), 1);
    assert.equal(count(f.calls, 'mergePullRequest'), 1);
  });
});

test('rejects forged signals and mismatched live source PRs', async (t) => {
  const cases = [
    ['missing source number', null, {}, 'invalid_signal'],
    ['string source number', '17', {}, 'invalid_signal'],
    ['zero source number', 0, {}, 'invalid_signal'],
    ['unsafe source number', Number.MAX_SAFE_INTEGER + 1, {}, 'invalid_signal'],
    ['live PR number mismatch', 17, { sourcePr: sourcePr({ number: 18 }) }, 'live_pr_mismatch'],
    ['unmerged live PR', 17, { sourcePr: sourcePr({ merged: false, merged_at: null, state: 'closed' }) }, 'not_merged'],
    ['wrong live base', 17, { sourcePr: sourcePr({ base: { ref: 'main', sha: base, repo: { full_name: repo } } }) }, 'not_merged'],
    ['forked live PR', 17, { sourcePr: sourcePr({ head: { ref: 'feature/topic', sha: head, repo: { full_name: 'other/fork' } } }) }, 'foreign_repository'],
    ['missing live merge commit', 17, { sourcePr: sourcePr({ merge_commit_sha: null }) }, 'invalid_event'],
  ];
  for (const [name, number, state, code] of cases) await t.test(name, async () => {
    const f = fixture(state);
    await assert.rejects(run(f, number), errorCode(code));
    if (!Number.isSafeInteger(number) || number < 1) assert.equal(count(f.calls, 'getPullRequest'), 0);
    assert.equal(count(f.calls, 'createPullRequest'), 0);
    assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
});

test('a newer experimental head superseding the successful source run blocks PR creation', async () => {
  const f = fixture({ branchExperimental: { name: 'experimental', sha: base } });
  assert.equal((await run(f)).status, 'stale');
  assert.equal(count(f.calls, 'createPullRequest'), 0);
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});

test('a live source PR whose merge commit is no longer the experimental tip cannot promote', async () => {
  const f = fixture({ sourcePr: sourcePr({ merge_commit_sha: base }) });
  assert.equal((await run(f, 17)).status, 'stale');
  assert.equal(count(f.calls, 'createPullRequest'), 0);
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});

test('foreign, forked, wrong-base/head, draft, ambiguous, or candidate-less PRs cannot dispatch', async (t) => {
  const cases = [
    ['foreign source repository', { sourcePr: sourcePr({ head: { ref: 'feature/topic', sha: head, repo: { full_name: 'other/fork' } } }) }, 'foreign_repository'],
    ['fork promotion branch', { currentPr: pr({ head: { ref: 'experimental', sha: experimentalTip, repo: { full_name: 'other/fork' } } }) }, 'fork'],
    ['wrong base', { currentPr: pr({ base: { ref: 'release/0.2.1', sha: base, repo: { full_name: repo } } }) }, 'wrong_base'],
    ['wrong head', { currentPr: pr({ head: { ref: 'dependency', sha: head, repo: { full_name: repo } } }) }, 'wrong_head'],
    ['draft', { currentPr: pr({ draft: true }) }, 'draft'],
    ['missing merge candidate', { currentPr: pr({ merge_commit_sha: null }) }, 'no_merge_candidate'],
    ['duplicate PRs', { prs: [pr(), pr({ number: 43 })] }, 'duplicate_promotion'],
  ];
  for (const [name, state, code] of cases) await t.test(name, async () => {
    const f = fixture(state);
    await assert.rejects(run(f), errorCode(code));
    assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
});

test('only one exact, completed, successful CI dispatch can authorize a merge', async (t) => {
  const cases = [
    ['missing run', { runs: [] }, 'run_timeout'],
    ['wrong SHA', { runs: [dispatchRun({ head_sha: experimentalTip })] }, 'run_timeout'],
    ['missing canonical tuple title', { runs: [dispatchRun({ display_title: undefined })] }, 'proof_missing'],
    ['duplicate runs', { runs: [dispatchRun(), dispatchRun({ id: runId + 1 })] }, 'duplicate_promotion'],
    ['failed run', { runs: [dispatchRun({ conclusion: 'failure' })] }, 'run_failed'],
    ['pending run', { runs: [dispatchRun({ status: 'in_progress', conclusion: null })] }, 'run_timeout'],
    ['wrong workflow path', { runs: [dispatchRun({ path: '.github/workflows/experimental.yml' })] }, 'run_timeout'],
    ['candidate branch workflow cannot prove promotion', { runs: [dispatchRun({ path: '.github/workflows/ci.yml@refs/heads/experimental' })] }, 'run_timeout'],
  ];
  for (const [name, state, code] of cases) await t.test(name, async () => {
    const f = fixture(state);
    await assert.rejects(run(f), errorCode(code));
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
});

test('a successful latest proof attempt after an earlier failed proof is eligible', async () => {
  const f = fixture({ preexistingRuns: [
    dispatchRun({ id: runId, conclusion: 'failure', run_attempt: 1 }),
    dispatchRun({ id: runId, run_attempt: 2 }),
  ] });
  await run(f);
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 1);
});

test('a higher failed attempt is current and blocks the earlier successful attempt', async () => {
  const f = fixture({ preexistingRuns: [
    dispatchRun({ id: runId, run_attempt: 1 }),
    dispatchRun({ id: runId, conclusion: 'failure', run_attempt: 2 }),
  ] });
  await assert.rejects(run(f), errorCode('run_failed'));
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});

test('distinct prior exact-tuple workflow run IDs block promotion', async () => {
  const f = fixture({ preexistingRuns: [dispatchRun(), dispatchRun({ id: runId + 1 })] });
  await assert.rejects(run(f), errorCode('duplicate_promotion'));
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});
test('an exact-tuple run cancelled before proof jobs still blocks a second dispatch', async () => {
  const f = fixture({ preexistingRuns: [dispatchRun({ status: 'cancelled', conclusion: 'cancelled' })], jobs: [] });
  await assert.rejects(run(f), errorCode('run_timeout'));
  assert.equal(count(f.calls, 'dispatchWorkflow'), 0);
  assert.equal(count(f.calls, 'mergePullRequest'), 0);
});
test('missing, failed, or skipped required proof, gate, and lane jobs cannot merge', async (t) => {
  const cases = [
    ['missing exact proof job', (jobs) => jobs.filter((job) => !job.name.startsWith('promotion proof')), 'run_timeout'],
    ['proof for another resulting tree', (jobs) => jobs.map((job) => job.name.startsWith('promotion proof') ? { ...job, name: job.name.replace(tree, base) } : job), 'run_timeout'],
    ['failed proof job', (jobs) => jobs.map((job) => job.name.startsWith('promotion proof') ? { ...job, conclusion: 'failure' } : job), 'proof_failed'],
    ['missing gate', (jobs) => jobs.filter((job) => job.name !== 'CI gate'), 'proof_missing'],
    ['failed gate', (jobs) => jobs.map((job) => job.name === 'CI gate' ? { ...job, conclusion: 'failure' } : job), 'proof_failed'],
    ['skipped proof', (jobs) => jobs.map((job) => job.name.startsWith('promotion proof') ? { ...job, conclusion: 'skipped' } : job), 'proof_failed'],
    ['skipped gate', (jobs) => jobs.map((job) => job.name === 'CI gate' ? { ...job, conclusion: 'skipped' } : job), 'proof_failed'],
    ['missing plugins job', (jobs) => jobs.filter((job) => job.name !== 'Plugins (validate and hook tests)'), 'proof_missing'],
    ['failed pet-hatchery job', (jobs) => jobs.map((job) => job.name === 'Pet Hatchery (Python tests)' ? { ...job, conclusion: 'failure' } : job), 'proof_failed'],
    ['skipped plugins job', (jobs) => jobs.map((job) => job.name === 'Plugins (validate and hook tests)' ? { ...job, conclusion: 'skipped' } : job), 'proof_failed'],
    ['missing Windows promotion tests', (jobs) => jobs.filter((job) => job.name !== 'Windows promotion contract tests'), 'proof_missing'],
    ['failed Windows promotion tests', (jobs) => jobs.map((job) => job.name === 'Windows promotion contract tests' ? { ...job, conclusion: 'failure' } : job), 'proof_failed'],
    ['skipped Windows promotion tests', (jobs) => jobs.map((job) => job.name === 'Windows promotion contract tests' ? { ...job, conclusion: 'skipped' } : job), 'proof_failed'],
  ];
  for (const [name, mutate, code] of cases) await t.test(name, async () => {
    const f = fixture(); f.state.jobs = mutate(f.state.jobs);
    await assert.rejects(run(f), errorCode(code));
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
});

test('candidate movement during final recheck blocks merge; an expected-head conflict is reported', async (t) => {
  await t.test('stale live candidate', async () => {
    const f = fixture(); let promotionReads = 0;
    f.deps.github.getPullRequest = async (...args) => {
      f.calls.push(['getPullRequest', ...args]);
      if (args[0] === f.state.sourcePr.number) return f.state.sourcePr;
      promotionReads += 1;
      return promotionReads > 1 ? pr({ head: { ref: 'experimental', sha: base, repo: { full_name: repo } } }) : f.state.currentPr;
    };
    await assert.rejects(run(f), errorCode('stale_candidate'));
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
  await t.test('same candidate tree with a different synthetic merge SHA is rejected', async () => {
    const f = fixture(); let promotionReads = 0;
    f.deps.github.getPullRequest = async (...args) => {
      f.calls.push(['getPullRequest', ...args]);
      if (args[0] === f.state.sourcePr.number) return f.state.sourcePr;
      promotionReads += 1;
      return promotionReads > 1 ? pr({ merge_commit_sha: alternateMerge }) : f.state.currentPr;
    };
    await assert.rejects(run(f), errorCode('merge_race'));
    assert.equal(count(f.calls, 'mergePullRequest'), 0);
  });
  await t.test('merge race', async () => {
    const f = fixture();
    f.deps.github.mergePullRequest = async (...args) => { f.calls.push(['mergePullRequest', ...args]); throw new Error('head changed'); };
    await assert.rejects(run(f), /head changed/);
    assert.equal(count(f.calls, 'mergePullRequest'), 1);
  });
});
