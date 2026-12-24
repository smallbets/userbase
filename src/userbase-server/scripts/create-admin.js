#!/usr/bin/env node
/* eslint-disable no-console */
import setup from '../setup'
import admin from '../admin'
import sqlite from '../sqlite'

const parseArgs = (argv) => {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--email' && argv[i + 1]) {
      args.email = argv[++i]
    } else if (a === '--password' && argv[i + 1]) {
      args.password = argv[++i]
    } else if (a === '--full-name' && argv[i + 1]) {
      args.fullName = argv[++i]
    } else if (a === '--help' || a === '-h') {
      args.help = true
    }
  }
  return args
}

const main = async () => {
  const args = parseArgs(process.argv.slice(2))
  const email = args.email || process.env.USERBASE_ADMIN_EMAIL
  const password = args.password || process.env.USERBASE_ADMIN_PASSWORD
  const fullName = args.fullName || process.env.USERBASE_ADMIN_FULL_NAME || 'Admin'

  if (args.help || !email || !password) {
    console.log('Usage: create-admin --email <email> --password <password> [--full-name <name>]')
    console.log('   or set USERBASE_ADMIN_EMAIL and USERBASE_ADMIN_PASSWORD environment variables.')
    process.exit(args.help ? 0 : 1)
  }

  if (!process.env.USERBASE_STORAGE_BACKEND) {
    process.env.USERBASE_STORAGE_BACKEND = 'sqlite'
  }
  if (!process.env.USERBASE_SELF_HOSTED) {
    process.env.USERBASE_SELF_HOSTED = '1'
  }

  await setup.init({})
  await admin.createAdmin(email.toLowerCase(), password, fullName)
  console.log(`Successfully created admin account for ${email.toLowerCase()}`)
  sqlite.close()
  process.exit(0)
}

main().catch((err) => {
  console.error('Failed to create admin:', err && err.data ? err.data : err)
  try { sqlite.close() } catch { /* ignore */ }
  process.exit(1)
})
