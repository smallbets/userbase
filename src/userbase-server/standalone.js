import fs from 'fs'
import express from 'express'
import logger from './logger'
import server from './server'
import admin from './admin'
import sqlite from './sqlite'
import selfHostedConfig from './selfHostedConfig'

if (process.env.USERBASE_SELF_HOSTED === undefined) {
  process.env.USERBASE_SELF_HOSTED = '1'
}
if (process.env.USERBASE_STORAGE_BACKEND === undefined) {
  process.env.USERBASE_STORAGE_BACKEND = 'sqlite'
}

const CONFLICT_STATUS_CODE = 409
const FORBIDDEN_STATUS_CODE = 403

const startStandalone = async () => {
  const app = express()
  app.set('trust proxy', 1)

  const httpPort = Number(process.env.PORT || process.env.HTTP_PORT || 8080)
  const httpsPort = Number(process.env.HTTPS_PORT || 8443)

  const httpsKeyPath = process.env.HTTPS_KEY_PATH
  const httpsCertPath = process.env.HTTPS_CERT_PATH
  const httpsKey = httpsKeyPath && fs.existsSync(httpsKeyPath) ? fs.readFileSync(httpsKeyPath) : undefined
  const httpsCert = httpsCertPath && fs.existsSync(httpsCertPath) ? fs.readFileSync(httpsCertPath) : undefined

  const userbaseConfig = {
    httpPort,
    httpsPort,
    httpsKey,
    httpsCert,
    emailDomain: process.env.EMAIL_DOMAIN || process.env.USERBASE_EMAIL_DOMAIN,
    disableInternalServer: process.env.USERBASE_ENABLE_INTERNAL_SERVER !== '1',
  }

  const handles = await server.start(express, app, userbaseConfig)

  // Optional non-interactive first-admin bootstrap via env vars
  const bootstrapEmail = process.env.USERBASE_ADMIN_EMAIL
  const bootstrapPassword = process.env.USERBASE_ADMIN_PASSWORD
  const bootstrapFullName = process.env.USERBASE_ADMIN_FULL_NAME || 'Admin'
  if (bootstrapEmail && bootstrapPassword) {
    try {
      const allowed = await admin.canCreateAdmin()
      if (!allowed) {
        logger.info('Skipping USERBASE_ADMIN_EMAIL bootstrap because an admin account already exists')
      } else {
        const atomicBootstrapLock = selfHostedConfig.isSelfHosted() && !selfHostedConfig.isAdminSignupExplicitlyAllowed()
        await admin.createAdmin(
          bootstrapEmail.toLowerCase(),
          bootstrapPassword,
          bootstrapFullName,
          undefined,
          undefined,
          false,
          { atomicBootstrapLock }
        )
        logger.info({ email: bootstrapEmail.toLowerCase() }, 'Bootstrapped initial self-hosted admin account')
      }
    } catch (e) {
      if (!e || (e.status !== CONFLICT_STATUS_CODE && e.status !== FORBIDDEN_STATUS_CODE)) {
        logger.warn({ err: e }, 'Failed to bootstrap initial admin account')
      }
    }
  }

  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info({ signal }, 'Shutting down Userbase self-hosted server...')

    const closeServer = (srv) => new Promise((resolve) => {
      if (!srv) return resolve()
      srv.close(() => resolve())
    })

    Promise.all([
      closeServer(handles && handles.httpServer),
      closeServer(handles && handles.httpsServer),
      closeServer(handles && handles.internalHttpServer),
    ]).finally(() => {
      if (selfHostedConfig.isSqliteBackend()) {
        sqlite.close()
      }
      process.exit(0)
    })

    setTimeout(() => {
      if (selfHostedConfig.isSqliteBackend()) {
        sqlite.close()
      }
      process.exit(1)
    }, 10000).unref()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

startStandalone().catch((err) => {
  logger.fatal({ err }, 'Fatal error starting standalone Userbase server')
  try {
    if (selfHostedConfig.isSqliteBackend()) sqlite.close()
  } catch { /* ignore */ }
  process.exit(1)
})
