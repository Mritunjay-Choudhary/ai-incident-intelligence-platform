import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { writeFile } from 'node:fs/promises'
import { createAccount, parseAccounts } from '../apps/incident-ingestion/src/dashboard/accounts.js'

// Keep passwords out of arguments, shell history, terminal echo and logs.
export async function provision(path, entries, prompt) {
  const accounts = []
  if (!entries.length || entries.length > 32) throw new Error('Invalid account count')
  for (const entry of entries) {
    if (!/^[a-z][a-z0-9_.-]{0,31}:(viewer|operator|approver)$/.test(entry)) throw new Error('Invalid entry')
    const [username, role] = entry.split(':')
    const password = await prompt('Password for ' + username)
    if (password !== await prompt('Confirm password')) throw new Error('Passwords differ')
    accounts.push(await createAccount(username, role, password))
  }
  const raw = JSON.stringify(accounts)
  parseAccounts(raw)
  await writeFile(path, "DASHBOARD_USERS='" + raw + "'\n", { flag: 'wx', mode: 0o600 })
}

if (import.meta.main) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Use an interactive terminal')
  const rl = createInterface({
    input: process.stdin, terminal: true, historySize: 0,
    output: new Writable({ write(_chunk, _encoding, done) { done() } }),
  })
  rl.on('SIGINT', () => rl.close())
  try {
    await provision(new URL('../.env.dashboard-users', import.meta.url), process.argv.slice(2), async label => {
      process.stdout.write(label + ' (hidden) ')
      const value = await rl.question('')
      process.stdout.write('\n')
      return value
    })
    console.log('Created .env.dashboard-users. Recreate ingestion to load the accounts.')
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Existing account file preserved.' :
      'Setup failed. Check unique username:role entries, matching passwords (12–128 bytes) and file access.')
    process.exitCode = 1
  } finally {
    rl.close()
  }
}
