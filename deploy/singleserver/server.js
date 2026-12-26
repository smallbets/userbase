'use strict'

const express = require('express')
const compression = require('compression')
const cors = require('cors')
const userbaseMod = require('../../npm_build/userbase-server')
const userbase = userbaseMod.default || userbaseMod

const app = express()

app.use(cors())
app.use(compression())

app.get('/admin', function (req, res) {
  res.redirect('/')
})

app.get('/admin/', function (req, res) {
  res.redirect('/')
})

async function start() {
  await userbase.start(express, app, {
    httpPort: Number(process.env.HTTP_PORT || process.env.PORT || 8080),
    emailDomain: process.env.EMAIL_DOMAIN,
    stripeRedirectUrl: process.env.STRIPE_REDIRECT_URL
  })
}

start().catch(function (err) {
  console.error('Failed to start Userbase server:', err)
  process.exit(1)
})
