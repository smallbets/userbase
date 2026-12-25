import https from 'https'
import logger from './logger'
import statusCodes from './statusCodes'

let cachedSmtpTransport = null
let cachedSmtpConfigKey = null

const getResendApiKey = () => {
  const key = process.env.USERBASE_RESEND_API_KEY || process.env.RESEND_API_KEY
  return key && key.trim() ? key.trim() : null
}

const getSmtpConfig = () => {
  const url = process.env.USERBASE_SMTP_URL || process.env.SMTP_URL
  if (url && url.trim()) {
    return { type: 'url', url: url.trim() }
  }

  const host = process.env.USERBASE_SMTP_HOST || process.env.SMTP_HOST
  if (host && host.trim()) {
    const portRaw = process.env.USERBASE_SMTP_PORT || process.env.SMTP_PORT
    const port = portRaw ? Number(portRaw) : 587
    const secureRaw = process.env.USERBASE_SMTP_SECURE || process.env.SMTP_SECURE
    const secure = secureRaw === '1' || secureRaw === 'true' || port === 465
    const user = process.env.USERBASE_SMTP_USER || process.env.SMTP_USER
    const pass = process.env.USERBASE_SMTP_PASS || process.env.SMTP_PASS

    const config = {
      type: 'host',
      host: host.trim(),
      port: Number.isFinite(port) ? port : 587,
      secure,
    }
    if (user || pass) {
      config.auth = { user: user || '', pass: pass || '' }
    }
    return config
  }

  return null
}

const getFromAddress = (emailDomain) => {
  const configured = process.env.USERBASE_EMAIL_FROM || process.env.EMAIL_FROM
  if (configured && configured.trim()) return configured.trim()
  if (emailDomain && emailDomain.trim()) return 'no-reply@' + emailDomain.trim()
  return 'no-reply@localhost'
}

const isEmailConfigured = () => {
  if (process.env.USERBASE_EMAIL_TRANSPORT === 'log') return true
  if (getResendApiKey()) return true
  if (getSmtpConfig()) return true
  return false
}

const sendViaResend = (apiKey, from, to, subject, body) => {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      from,
      to: [to],
      subject,
      html: body,
      text: body.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''),
    })

    const req = https.request(
      {
        hostname: 'api.resend.com',
        path: '/emails',
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
        },
        timeout: 15000,
      },
      (res) => {
        let chunks = ''
        res.on('data', (d) => { chunks += d })
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve()
          } else {
            reject(new Error(`Resend API error (${res.statusCode}): ${chunks}`))
          }
        })
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error('Resend API request timed out'))
    })
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

const getSmtpTransport = (smtpConfig) => {
  const key = JSON.stringify(smtpConfig)
  if (cachedSmtpTransport && cachedSmtpConfigKey === key) {
    return cachedSmtpTransport
  }

  const nodemailer = require('nodemailer')
  if (smtpConfig.type === 'url') {
    cachedSmtpTransport = nodemailer.createTransport(smtpConfig.url)
  } else {
    const opts = {
      host: smtpConfig.host,
      port: smtpConfig.port,
      secure: smtpConfig.secure,
    }
    if (smtpConfig.auth) opts.auth = smtpConfig.auth
    cachedSmtpTransport = nodemailer.createTransport(opts)
  }
  cachedSmtpConfigKey = key
  return cachedSmtpTransport
}

const sendSelfHostedEmail = async (to, subject, body, emailDomain) => {
  const from = getFromAddress(emailDomain)

  if (process.env.USERBASE_EMAIL_TRANSPORT === 'log') {
    logger.info({ to, from, subject }, 'Email delivery logged (USERBASE_EMAIL_TRANSPORT=log)')
    return
  }

  const resendApiKey = getResendApiKey()
  if (resendApiKey) {
    await sendViaResend(resendApiKey, from, to, subject, body)
    logger.info('Email sent successfully via Resend')
    return
  }

  const smtpConfig = getSmtpConfig()
  if (smtpConfig) {
    const transport = getSmtpTransport(smtpConfig)
    await transport.sendMail({
      from,
      to,
      subject,
      html: body,
      text: body.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''),
    })
    logger.info('Email sent successfully via SMTP')
    return
  }

  const message = 'Email is not configured on this server. Set SMTP_URL/SMTP_HOST or RESEND_API_KEY to enable password reset emails.'
  logger.warn(message)
  const err = new Error(message)
  err.status = statusCodes['Service Unavailable'] || 503
  err.data = message
  err.error = { name: 'EmailNotConfigured', message }
  throw err
}

const resetCache = () => {
  cachedSmtpTransport = null
  cachedSmtpConfigKey = null
}

export default {
  isEmailConfigured,
  sendSelfHostedEmail,
  getFromAddress,
  resetCache,
}
