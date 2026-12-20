import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

function read(path) {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return ''
  if (!file.isFile()) throw new Error('Expected an ordinary environment file.')
  return readFileSync(path, 'utf8')
}

// Compose interpolates the same root setting into both services. Do not
// import the proxy's entire environment into the database-connected API.
export function configureDashboard(root) {
  const path = resolve(root, '.env')
  const current = read(path)
  const entries = [...current.matchAll(/^[ \t]*(?:export[ \t]+)?DASHBOARD_TOKEN[ \t]*=.*$/gm)]
  const existing = parseEnv(current).DASHBOARD_TOKEN
  const valid = /^[\w-]{32,128}$/
  if (entries.length > 1) throw new Error('Multiple root DASHBOARD_TOKEN entries. Check the root .env.')
  if (existing && valid.test(existing)) return 'already configured'
  if (existing || (entries.length && !/=[ \t]*(?:''|"")?[ \t]*$/.test(entries[0][0]))) {
    throw new Error('Check the existing root DASHBOARD_TOKEN. No changes made.')
  }
  const local = parseEnv(read(resolve(root, 'apps/dashboard/.env'))).DASHBOARD_TOKEN
  if (local && !valid.test(local)) throw new Error('Invalid dashboard token format. No changes made.')
  const token = local || randomBytes(32).toString('base64url')
  const assignment = 'DASHBOARD_TOKEN=' + token
  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const updated = entries.length
    ? current.replace(entries[0][0], assignment)
    : current + (current && !current.endsWith('\n') ? eol : '') + assignment + eol
  if (parseEnv(updated).DASHBOARD_TOKEN !== token) throw new Error('Check the root .env syntax.')
  writeFileSync(path, updated, { mode: 0o600 })
  return local ? 'configured from apps/dashboard/.env' : 'configured with a new token'
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  console.log('Root dashboard setting ' + configureDashboard(fileURLToPath(new URL('../', import.meta.url))))
  console.log('Recreate both services with docker compose --profile dashboard up -d --build incident-ingestion dashboard')
}
