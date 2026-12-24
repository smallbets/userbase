#!/usr/bin/env node
/* eslint-disable no-console */
import path from 'path'
import aws from 'aws-sdk'
import setup from '../setup'
import connection from '../connection'
import sqlite from '../sqlite'
import exporter from '../exporter'

const parseArgs = (argv) => {
  const args = {
    includeSessions: true,
    concurrency: 8,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--admin-id' && argv[i + 1]) {
      args.adminId = argv[++i]
    } else if (a === '--email' && argv[i + 1]) {
      args.email = argv[++i]
    } else if ((a === '--out' || a === '-o') && argv[i + 1]) {
      args.out = argv[++i]
    } else if (a === '--cache-dir' && argv[i + 1]) {
      args.cacheDir = argv[++i]
    } else if (a === '--concurrency' && argv[i + 1]) {
      args.concurrency = Number(argv[++i]) || 8
    } else if (a === '--no-sessions') {
      args.includeSessions = false
    } else if (a === '--help' || a === '-h') {
      args.help = true
    }
  }
  return args
}

const printUsage = () => {
  console.log(`Usage: export-tenant (--admin-id <id> | --email <email>) [options]

Strictly read-only tenant exporter: exports one tenant from Userbase (AWS DynamoDB+S3
or local SQLite when USERBASE_STORAGE_BACKEND=sqlite) into a self-hosted SQLite archive.

Options:
  --admin-id <id>       Admin ID to export
  --email <email>       Admin email to export
  --out, -o <path>      Output path for .db.gz (default: ./userbase-export-<adminId>.db.gz)
  --cache-dir <dir>     Local directory to cache immutable S3 blobs for fast delta re-exports
  --concurrency <n>     Concurrent S3 downloads (default: 8)
  --no-sessions         Skip exporting active sessions
  --help, -h            Show this help message
`)
}

const main = async () => {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || (!args.adminId && !args.email)) {
    printUsage()
    process.exit(args.help ? 0 : 1)
  }

  let ddbClient
  let s3Client
  let buckets

  if (process.env.USERBASE_STORAGE_BACKEND === 'sqlite') {
    await sqlite.init()
    ddbClient = sqlite.getDdbClient()
    s3Client = sqlite.getS3Client()
    buckets = { dbStates: 'database-states', files: 'files' }
  } else {
    const profile = 'encrypted'
    const chain = new aws.CredentialProviderChain([
      function () { return new aws.EnvironmentCredentials('AWS') },
      function () { return new aws.EnvironmentCredentials('AMAZON') },
      function () { return new aws.SharedIniFileCredentials({ profile }) },
      function () { return new aws.ECSCredentials() },
      function () { return new aws.ProcessCredentials({ profile }) },
      function () { return new aws.EC2MetadataCredentials() }
    ])
    aws.config.credentials = await chain.resolvePromise()
    const defaultRegion = process.env.AWS_REGION || (process.env.NODE_ENV === 'development' ? 'us-west-2' : 'us-east-1')
    aws.config.update({ region: defaultRegion })

    const httpsHttpOptions = { agent: connection.httpsAgent }
    const sts = new aws.STS({ apiVersion: '2011-06-15', httpOptions: httpsHttpOptions })
    const accountInfo = await sts.getCallerIdentity({}).promise()
    const accountId = accountInfo.Account

    const prefix = setup.adminTableName.replace(/admins$/, '')
    ddbClient = connection.ddbClient()
    s3Client = new aws.S3({ apiVersion: '2006-03-01', httpOptions: httpsHttpOptions })
    buckets = {
      dbStates: `${prefix}database-states-${accountId}`,
      files: `${prefix}files-${accountId}`,
    }
  }

  const gzipOutputPath = args.out
    ? path.resolve(args.out)
    : path.resolve(`userbase-export-${args.adminId || 'tenant'}.db.gz`)
  const outputPath = gzipOutputPath.endsWith('.gz')
    ? gzipOutputPath.slice(0, -3)
    : `${gzipOutputPath}.db`

  const manifest = await exporter.exportTenantToSqlite({
    adminId: args.adminId,
    email: args.email,
    ddbClient,
    s3Client,
    buckets,
    outputPath,
    gzipOutputPath,
    cacheDir: args.cacheDir ? path.resolve(args.cacheDir) : undefined,
    includeSessions: args.includeSessions,
    concurrency: args.concurrency,
  })

  if (process.env.USERBASE_STORAGE_BACKEND === 'sqlite') {
    sqlite.close()
  }

  console.log(JSON.stringify(manifest, null, 2))
}

main().catch((err) => {
  console.error('Tenant export failed:', err && err.stack ? err.stack : err)
  try { sqlite.close() } catch { /* ignore */ }
  process.exit(1)
})
