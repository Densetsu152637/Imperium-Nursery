import { appendFile } from 'node:fs/promises'

const isSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value)
const fail = (message) => { throw new Error(message) }

async function main() {
  const repository = process.env.GITHUB_REPOSITORY
  const apiUrl = process.env.GITHUB_API_URL ?? 'https://api.github.com'
  const token = process.env.GITHUB_TOKEN
  const number = process.env.PROMOTION_PR
  const head = process.env.PROMOTION_HEAD
  const base = process.env.PROMOTION_BASE
  const mergeSha = process.env.PROMOTION_MERGE_SHA
  const tree = process.env.PROMOTION_TREE
  if (!repository || !token || !/^\d+$/.test(number ?? '') || !isSha(head) || !isSha(base) || !isSha(mergeSha) || !isSha(tree)) {
    fail('Promotion inputs are missing or malformed.')
  }
  const root = `${apiUrl}/repos/${repository}`
  const request = async (path) => {
    const response = await fetch(`${root}${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    if (!response.ok) fail(`GitHub API read failed with ${response.status}.`)
    return response.json()
  }
  const pr = await request(`/pulls/${number}`)
  if (pr.state !== 'open' || pr.draft || pr.merged ||
      pr.head?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      pr.head?.ref !== 'experimental' || pr.base?.ref !== 'main' ||
      pr.head?.sha !== head || pr.base?.sha !== base ||
      pr.merge_commit_sha !== mergeSha || pr.mergeable === false) {
    fail('The live promotion pull request no longer matches its checked tuple.')
  }
  const [experimental, main, candidate] = await Promise.all([
    request('/branches/experimental'), request('/branches/main'), request(`/commits/${mergeSha}`),
  ])
  if (experimental.commit?.sha !== head || main.commit?.sha !== base || candidate.tree?.sha !== tree) {
    fail('The live branch heads or exact synthetic merge commit/tree changed.')
  }
  await appendFile(process.env.GITHUB_OUTPUT, `valid=true\nmerge_sha=${mergeSha}\n`)
}

main().catch((error) => {
  console.error(`promotion_candidate_invalid: ${error.message}`)
  process.exitCode = 1
})
