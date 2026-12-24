import https from 'https'
import aws from 'aws-sdk'
import selfHostedConfig from './selfHostedConfig'
import sqlite from './sqlite'

if (process.env.AWS_NODEJS_CONNECTION_REUSE_ENABLED === undefined) {
  process.env.AWS_NODEJS_CONNECTION_REUSE_ENABLED = '1'
}

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  rejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ? false : true,
})
httpsAgent.setMaxListeners(0)

let ddbClient = null

exports.httpsAgent = httpsAgent

exports.ddbClient = function () {
  if (selfHostedConfig.isSqliteBackend()) {
    return sqlite.getDdbClient()
  }
  if (ddbClient) return ddbClient
  ddbClient = new aws.DynamoDB.DocumentClient({
    httpOptions: {
      agent: httpsAgent,
    },
  })
  return ddbClient
}
