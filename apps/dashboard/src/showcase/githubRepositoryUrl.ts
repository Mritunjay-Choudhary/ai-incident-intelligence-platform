export function githubRepositoryUrl(value: string | undefined) {
  const match = /^(https:\/\/github\.com\/[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9._-]+)\/?$/i.exec(value ?? '')
  if (!match || match[0] !== value) return undefined
  const repo = match[1].slice(match[1].lastIndexOf('/') + 1)
  if (repo === '.' || repo === '..') return undefined
  return match[1]
}
