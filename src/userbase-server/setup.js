import aws from 'aws-sdk'
import os from 'os'
import logger from './logger'
import crypto from './crypto'
import peers from './peers'
import nightly from './nightly'
import connection from './connection'
import selfHostedConfig from './selfHostedConfig'
import emailService from './email'
import sqlite from './sqlite'

let awsAccountId
let initialized = false

const defaultRegion = process.env.NODE_ENV == 'development' ? 'us-west-2' : 'us-east-1'

const defineUsername = () => {
  let appUsername = ''
  if (process.env.NODE_ENV == 'development') {
    if (process.env.USERNAME) {
      appUsername = process.env.USERNAME
    } else {
      appUsername = os.userInfo().username
    }
  } else {
    appUsername = 'prod-v1'
  }
  return appUsername
}

logger.info("Running as USER: " + defineUsername())

// if running in dev mode, prefix the DynamoDB tables and S3 buckets with the username
const resourceNamePrefix = 'userbase-' + defineUsername() + '-'
const ddbTableGroup = 'userbase-' + defineUsername()

const adminTableName = resourceNamePrefix + 'admins'
const adminAccessTokensTableName = resourceNamePrefix + 'admin-access-tokens'
const appsTableName = resourceNamePrefix + 'apps'
const domainWhitelistTableName = resourceNamePrefix + 'domain-whitelist'
const usersTableName = resourceNamePrefix + 'users'
const sessionsTableName = resourceNamePrefix + 'sessions'
const databaseTableName = resourceNamePrefix + 'databases'
const userDatabaseTableName = resourceNamePrefix + 'user-databases'
const transactionsTableName = resourceNamePrefix + 'transactions'
const deletedUsersTableName = resourceNamePrefix + 'deleted-users'
const deletedAppsTableName = resourceNamePrefix + 'deleted-apps'
const deletedAdminsTableName = resourceNamePrefix + 'deleted-admins'
const dbStatesBucketNamePrefix = resourceNamePrefix + 'database-states'
const filesBucketNamePrefix = resourceNamePrefix + 'files'
const secretManagerSecretId = resourceNamePrefix + 'env'

exports.adminTableName = adminTableName
exports.adminAccessTokensTableName = adminAccessTokensTableName
exports.appsTableName = appsTableName
exports.domainWhitelistTableName = domainWhitelistTableName
exports.usersTableName = usersTableName
exports.sessionsTableName = sessionsTableName
exports.databaseTableName = databaseTableName
exports.userDatabaseTableName = userDatabaseTableName
exports.transactionsTableName = transactionsTableName
exports.deletedUsersTableName = deletedUsersTableName
exports.deletedAppsTableName = deletedAppsTableName
exports.deletedAdminsTableName = deletedAdminsTableName

const adminIdIndex = 'AdminIdIndex'
const accessTokenIndex = 'AccessTokenIndex'
const userIdIndex = 'UserIdIndex'
const appIdIndex = 'AppIdIndex'
const authTokenIndex = 'AuthTokenIndex'
const shareTokenIdReadOnlyIndex = 'ShareTokenIdReadOnlyIndex'
const shareTokenIdWriteIndex = 'ShareTokenIdWriteIndex'
const subscriptionPlanIndex = 'SubscriptionPlanIndex'
const userDatabaseIdIndex = 'UserDatabaseIdIndex'

exports.adminIdIndex = adminIdIndex
exports.accessTokenIndex = accessTokenIndex
exports.userIdIndex = userIdIndex
exports.appIdIndex = appIdIndex
exports.authTokenIndex = authTokenIndex
exports.shareTokenIdReadOnlyIndex = shareTokenIdReadOnlyIndex
exports.shareTokenIdWriteIndex = shareTokenIdWriteIndex
exports.subscriptionPlanIndex = subscriptionPlanIndex
exports.userDatabaseIdIndex = userDatabaseIdIndex

const _getBucketName = function (bucketNamePrefix) {
  if (!initialized || !awsAccountId) {
    throw new Error('Setup not initialized')
  }

  return bucketNamePrefix + '-' + awsAccountId
}

const getDbStatesBucketName = function () {
  if (selfHostedConfig.isSqliteBackend()) {
    if (!initialized) throw new Error('Setup not initialized')
    return 'database-states'
  }
  return _getBucketName(dbStatesBucketNamePrefix)
}

const getFilesBucketName = function () {
  if (selfHostedConfig.isSqliteBackend()) {
    if (!initialized) throw new Error('Setup not initialized')
    return 'files'
  }
  return _getBucketName(filesBucketNamePrefix)
}

let s3
const getS3Connection = () => s3
exports.s3 = getS3Connection
exports.getDbStatesBucketName = getDbStatesBucketName
exports.getFilesBucketName = getFilesBucketName

let sm
exports.setupSM = setupSM
exports.getSecrets = getSecrets
exports.updateSecrets = updateSecrets

let emailDomain
let ses
exports.sendEmail = sendEmail

exports.init = async function (userbaseConfig) {
  if (selfHostedConfig.isSqliteBackend()) {
    emailDomain = userbaseConfig && userbaseConfig.emailDomain
    await sqlite.init()
    s3 = sqlite.getS3Client()
    initialized = true
    await setupSM()
    if (!peers.ipAddresses) peers.ipAddresses = []
    nightly()
    return
  }

  // look for AWS credentials under the 'encrypted' profile
  const profile = 'encrypted'

  // create a custom AWS credentials chain to provide the custom profile
  const chain = new aws.CredentialProviderChain([
    function () { return new aws.EnvironmentCredentials('AWS') },
    function () { return new aws.EnvironmentCredentials('AMAZON') },
    function () { return new aws.SharedIniFileCredentials({ profile }) },
    function () { return new aws.ECSCredentials() },
    function () { return new aws.ProcessCredentials({ profile }) },
    function () { return new aws.EC2MetadataCredentials() }
  ])

  logger.info('Loading AWS credentials')
  // eslint-disable-next-line require-atomic-updates
  aws.config.credentials = await chain.resolvePromise()

  logger.info('Default AWS region: ' + defaultRegion)
  aws.config.update({ region: defaultRegion })

  const httpsHttpOptions = { agent: connection.httpsAgent }

  // get the AWS account id
  const accountInfo = await (new aws.STS({ apiVersion: '2011-06-15', httpOptions: httpsHttpOptions })).getCallerIdentity({}).promise()
  awsAccountId = accountInfo.Account
  logger.info(`Running as Account ID: ${awsAccountId}`)

  // remember the email domain
  emailDomain = userbaseConfig.emailDomain

  initialized = true

  await setupDdb()
  await setupS3()
  await setupSM()
  await setupSes()
  await setupEc2PeerDiscovery()

  // kick off the interval to run nightly job
  nightly()
}

async function setupDdb() {
  const ddb = new aws.DynamoDB({ apiVersion: '2012-08-10', httpOptions: { agent: connection.httpsAgent } })

  // the admin table holds a record per admin account
  const adminTableParams = {
    TableName: adminTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'email', AttributeType: 'S' },
      { AttributeName: 'admin-id', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'email', KeyType: 'HASH' }
    ],
    GlobalSecondaryIndexes: [{
      IndexName: adminIdIndex,
      KeySchema: [
        { AttributeName: 'admin-id', KeyType: 'HASH' }
      ],
      Projection: { ProjectionType: 'ALL' }
    }]
  }

  // the admin table holds a record per admin account
  const adminAccessTokensTableParams = {
    TableName: adminAccessTokensTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'admin-id', AttributeType: 'S' },
      { AttributeName: 'label', AttributeType: 'S' },
      { AttributeName: 'access-token', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'admin-id', KeyType: 'HASH' },
      { AttributeName: 'label', KeyType: 'RANGE' }
    ],
    GlobalSecondaryIndexes: [{
      IndexName: accessTokenIndex,
      KeySchema: [
        { AttributeName: 'access-token', KeyType: 'HASH' }
      ],
      Projection: { ProjectionType: 'ALL' }
    }]
  }

  // the apps table holds a record for apps per admin account
  const appsTableParams = {
    TableName: appsTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'admin-id', AttributeType: 'S' },
      { AttributeName: 'app-name', AttributeType: 'S' },
      { AttributeName: 'app-id', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'admin-id', KeyType: 'HASH' },
      { AttributeName: 'app-name', KeyType: 'RANGE' }
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: appIdIndex,
        KeySchema: [
          { AttributeName: 'app-id', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      }
    ]
  }

  // the domain whitelist table holds a record for each whitelisted domain per app
  const domainWhitelistTableParams = {
    TableName: domainWhitelistTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'app-id', AttributeType: 'S' },
      { AttributeName: 'domain', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'app-id', KeyType: 'HASH' },
      { AttributeName: 'domain', KeyType: 'RANGE' }
    ],
  }

  // the users table holds a record for user per app
  const usersTableParams = {
    TableName: usersTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'username', AttributeType: 'S' },
      { AttributeName: 'app-id', AttributeType: 'S' },
      { AttributeName: 'user-id', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'username', KeyType: 'HASH' },
      { AttributeName: 'app-id', KeyType: 'RANGE' }
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: userIdIndex,
        KeySchema: [
          { AttributeName: 'user-id', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      },
      {
        IndexName: appIdIndex,
        KeySchema: [
          { AttributeName: 'app-id', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      }
    ]
  }

  // the sessions table holds a record per admin OR user session
  const sessionsTableParams = {
    TableName: sessionsTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'session-id', AttributeType: 'S' },
      { AttributeName: 'auth-token', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'session-id', KeyType: 'HASH' }
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: authTokenIndex,
        KeySchema: [
          { AttributeName: 'auth-token', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      },
    ]
  }
  const sessionsTimeToLive = {
    TableName: sessionsTableName,
    TimeToLiveSpecification: {
      AttributeName: 'ttl',
      Enabled: true
    }
  }

  // the database table holds a record per database
  const databaseTableParams = {
    AttributeDefinitions: [
      { AttributeName: 'database-id', AttributeType: 'S' },
      { AttributeName: 'share-token-id-read-only', AttributeType: 'S' },
      { AttributeName: 'share-token-id-write', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'database-id', KeyType: 'HASH' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
    TableName: databaseTableName,
    GlobalSecondaryIndexes: [
      {
        IndexName: shareTokenIdReadOnlyIndex,
        KeySchema: [
          { AttributeName: 'share-token-id-read-only', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      },
      {
        IndexName: shareTokenIdWriteIndex,
        KeySchema: [
          { AttributeName: 'share-token-id-write', KeyType: 'HASH' }
        ],
        Projection: { ProjectionType: 'ALL' }
      }
    ]
  }

  // the user database table holds a record for each user database relationship
  const userDatabaseTableParams = {
    AttributeDefinitions: [
      { AttributeName: 'user-id', AttributeType: 'S' },
      { AttributeName: 'database-name-hash', AttributeType: 'S' },
      { AttributeName: 'database-id', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'user-id', KeyType: 'HASH' },
      { AttributeName: 'database-name-hash', KeyType: 'RANGE' }
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: userDatabaseIdIndex,
        KeySchema: [
          { AttributeName: 'database-id', KeyType: 'HASH' },
          { AttributeName: 'user-id', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' }
      },
    ],
    BillingMode: 'PAY_PER_REQUEST',
    TableName: userDatabaseTableName
  }
  const userDatabasesTimeToLive = {
    TableName: userDatabaseTableName,
    TimeToLiveSpecification: {
      AttributeName: 'ttl',
      Enabled: true
    }
  }

  // the transactions table holds a record per database transaction
  const transactionsTableParams = {
    AttributeDefinitions: [
      { AttributeName: 'database-id', AttributeType: 'S' },
      { AttributeName: 'sequence-no', AttributeType: 'N' }
    ],
    KeySchema: [
      { AttributeName: 'database-id', KeyType: 'HASH' },
      { AttributeName: 'sequence-no', KeyType: 'RANGE' }
    ],
    BillingMode: 'PAY_PER_REQUEST',
    TableName: transactionsTableName
  }

  // the deleted users table holds a record per deleted user
  const deletedUsersTableParams = {
    TableName: deletedUsersTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'user-id', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'user-id', KeyType: 'HASH' }
    ]
  }

  // the deleted apps table holds a record per deleted app
  const deletedAppsTableParams = {
    TableName: deletedAppsTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'app-id', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'app-id', KeyType: 'HASH' }
    ]
  }

  // the deleted apps table holds a record per deleted app
  const deletedAdminsTableParams = {
    TableName: deletedAdminsTableName,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'admin-id', AttributeType: 'S' }
    ],
    KeySchema: [
      { AttributeName: 'admin-id', KeyType: 'HASH' }
    ]
  }

  logger.info('Creating DynamoDB tables if necessary')
  await Promise.all([
    createTable(ddb, adminTableParams),
    createTable(ddb, adminAccessTokensTableParams),
    createTable(ddb, appsTableParams),
    createTable(ddb, domainWhitelistTableParams),
    createTable(ddb, usersTableParams),
    createTable(ddb, sessionsTableParams),
    createTable(ddb, databaseTableParams),
    createTable(ddb, userDatabaseTableParams),
    createTable(ddb, transactionsTableParams),
    createTable(ddb, deletedUsersTableParams),
    createTable(ddb, deletedAppsTableParams),
    createTable(ddb, deletedAdminsTableParams),
  ])

  logger.info('Setting time to live on tables if necessary')
  await Promise.all([
    setTimeToLive(ddb, sessionsTimeToLive),
    setTimeToLive(ddb, userDatabasesTimeToLive),
  ])
}

async function setupS3() {
  s3 = new aws.S3({ apiVersion: '2006-03-01', httpOptions: { agent: connection.httpsAgent } })

  // holds database's encrypted states
  const dbStatesBucketParams = {
    Bucket: getDbStatesBucketName(),
    ACL: 'private'
  }

  // holds encrypted files
  const filesBucketParams = {
    Bucket: getFilesBucketName(),
    ACL: 'private'
  }

  logger.info('Creating S3 buckets if necessary')
  await Promise.all([
    createBucket(s3, dbStatesBucketParams),
    createBucket(s3, filesBucketParams),
  ])
}

async function createTable(ddb, params) {
  params.Tags = [{ Key: 'DDBTableGroupKey-' + ddbTableGroup, Value: ddbTableGroup }]

  try {
    await ddb.createTable(params).promise()
    logger.info(`Table ${params.TableName} created successfully`)
  } catch (e) {
    if (!e.message.includes('Table already exists')) {
      throw e
    }
  }

  await ddb.waitFor('tableExists', { TableName: params.TableName, $waiter: { delay: 2, maxAttempts: 60 } }).promise()

  const enableBackup = async function () {
    try {
      await ddb.updateContinuousBackups({ TableName: params.TableName, PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true } }).promise()
    } catch (e) {
      if (e.code === 'ContinuousBackupsUnavailableException') {
        setTimeout(enableBackup, 15000)
      } else {
        logger.error(e)
        throw e
      }
    }
  }

  enableBackup()
}

async function setTimeToLive(ddb, params) {
  try {
    await ddb.updateTimeToLive(params).promise()
    logger.info(`Time to live set on ${params.TableName} successfully`)
  } catch (e) {
    if (!e.message.includes('TimeToLive is already enabled')) {
      throw e
    }
  }
}

async function createBucket(s3, params) {
  try {
    await s3.createBucket(params).promise()
    logger.info(`Bucket ${params.Bucket} created successfully`)
  } catch (e) {
    if (!e.message.includes('Your previous request to create the named bucket succeeded')) {
      throw e
    }
  }

  await s3.waitFor('bucketExists', { Bucket: params.Bucket, $waiter: { delay: 2, maxAttempts: 60 } }).promise()

  await s3.putPublicAccessBlock({
    Bucket: params.Bucket,
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true
    }
  }).promise()

  await s3.putBucketEncryption({
    Bucket: params.Bucket,
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }]
    }
  }).promise()
}

function getSecretsS3Config() {
  if (selfHostedConfig.isSqliteBackend()) {
    return { bucket: 'secrets', key: 'secrets.json' }
  }

  const rawBucket = process.env.USERBASE_SECRETS_S3_BUCKET
  const rawKey = process.env.USERBASE_SECRETS_S3_KEY
  const hasBucket = rawBucket !== undefined && rawBucket !== ''
  const hasKey = rawKey !== undefined && rawKey !== ''

  if (!hasBucket && !hasKey) {
    return null
  }

  const bucket = hasBucket ? rawBucket.trim() : ''
  const key = hasKey ? rawKey.trim() : ''

  if (!bucket || !key) {
    throw new Error('Both USERBASE_SECRETS_S3_BUCKET and USERBASE_SECRETS_S3_KEY must be set to non-empty values to load secrets from S3')
  }

  return { bucket, key }
}

function getS3ClientForSecrets() {
  const client = exports.s3()
  if (client) return client
  s3 = new aws.S3({ apiVersion: '2006-03-01', httpOptions: { agent: connection.httpsAgent } })
  return s3
}

function getSecretsManagerClient() {
  if (!sm) {
    sm = new aws.SecretsManager({ httpOptions: { agent: connection.httpsAgent } })
  }
  return sm
}

async function setupSM() {
  const s3Config = getSecretsS3Config()

  if (s3Config) {
    logger.info(`Setting environment variables from S3 secrets object s3://${s3Config.bucket}/${s3Config.key}`)
    getS3ClientForSecrets()
  } else {
    logger.info('Setting environment variables from secrets manager')
    sm = new aws.SecretsManager({ httpOptions: { agent: connection.httpsAgent } })
  }

  const secrets = await getSecrets()

  if (!secrets[crypto.diffieHellman.dhPrivateKeyName]) {
    await setupDhSecret(secrets)
  }

  for (const [key, value] of Object.entries(secrets)) {
    process.env['sm.' + key] = value
  }
}

async function setupDhSecret(secrets) {
  const dhPrivateKey = crypto.diffieHellman.generatePrivateKey().toString('hex')

  await updateSecrets(secrets, crypto.diffieHellman.dhPrivateKeyName, dhPrivateKey)

  logger.info('Successfully created diffie hellman private key')
}

async function getSecretsFromS3(s3Config) {
  let data
  try {
    data = await getS3ClientForSecrets().getObject({
      Bucket: s3Config.bucket,
      Key: s3Config.key
    }).promise()
  } catch (e) {
    const isNotFound = e && (
      e.code === 'NoSuchKey' ||
      (e.statusCode === 404 && e.code !== 'NoSuchBucket')
    )
    if (isNotFound) {
      logger.info(`Secrets object s3://${s3Config.bucket}/${s3Config.key} not found; initializing empty secrets`)
      return {}
    }

    const errCode = (e && (e.code || e.name)) || 'UnknownError'
    const errMsg = (e && e.message) || String(e)
    const err = new Error(`Failed to read secrets from s3://${s3Config.bucket}/${s3Config.key} (${errCode}): ${errMsg}`)
    if (e && e.code) err.code = e.code
    if (e && e.statusCode) err.statusCode = e.statusCode
    throw err
  }

  if (!data || data.Body === undefined || data.Body === null) {
    throw new Error(`Secrets object s3://${s3Config.bucket}/${s3Config.key} is empty`)
  }

  let rawBody
  if (Buffer.isBuffer(data.Body)) {
    rawBody = data.Body.toString('utf8')
  } else if (typeof data.Body === 'string') {
    rawBody = data.Body
  } else {
    rawBody = Buffer.from(data.Body).toString('utf8')
  }

  if (!rawBody.trim()) {
    throw new Error(`Secrets object s3://${s3Config.bucket}/${s3Config.key} is empty`)
  }

  let secrets
  try {
    secrets = JSON.parse(rawBody)
  } catch {
    throw new Error(`Failed to parse secrets JSON from s3://${s3Config.bucket}/${s3Config.key}`)
  }

  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
    throw new Error(`Invalid secrets JSON in s3://${s3Config.bucket}/${s3Config.key}: expected a JSON object`)
  }

  return secrets
}

async function getSecrets() {
  const s3Config = getSecretsS3Config()
  if (s3Config) {
    return await getSecretsFromS3(s3Config)
  }

  const smClient = getSecretsManagerClient()

  try {
    await smClient.createSecret({ Name: secretManagerSecretId }).promise()
  } catch (e) {
    if (e.code !== 'ResourceExistsException') {
      throw e
    }
  }

  try {
    const secret = await smClient.getSecretValue({ SecretId: secretManagerSecretId }).promise()
    const secrets = JSON.parse(secret.SecretString)
    return secrets
  } catch (e) {
    if (e.code !== 'ResourceNotFoundException') {
      throw e
    }
    return {}
  }
}

async function updateSecrets(secrets, secretKeyName, secretValue) {
  const s3Config = getSecretsS3Config()
  const updatedSecrets = Object.assign({}, secrets)
  updatedSecrets[secretKeyName] = secretValue

  if (s3Config) {
    const params = {
      Bucket: s3Config.bucket,
      Key: s3Config.key,
      Body: JSON.stringify(updatedSecrets),
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256'
    }

    await getS3ClientForSecrets().putObject(params).promise()
  } else {
    const params = {
      SecretId: secretManagerSecretId,
      SecretString: JSON.stringify(updatedSecrets)
    }

    await getSecretsManagerClient().updateSecret(params).promise()
  }

  secrets[secretKeyName] = secretValue
  process.env['sm.' + secretKeyName] = secretValue
}

async function setupSes() {
  logger.info('Setting up SES')
  ses = new aws.SES({ httpOptions: { agent: connection.httpsAgent } })
}

async function sendEmail(to, subject, body) {
  if (selfHostedConfig.isSelfHosted() || selfHostedConfig.isSqliteBackend()) {
    await emailService.sendSelfHostedEmail(to, subject, body, emailDomain)
    return
  }

  if (!emailDomain) {
    throw new Error('Email domain not set')
  }

  const params = {
    Source: 'no-reply@' + emailDomain,
    Destination: { ToAddresses: [to] },
    Message: {
      Subject: { Data: subject, Charset: 'UTF-8' },
      Body: {
        Text: { Data: body, Charset: 'UTF-8' },
        Html: { Data: body, Charset: 'UTF-8' }
      }
    }
  }

  try {
    await ses.sendEmail(params).promise()
    logger.info('Email sent successfully')
  } catch (e) {
    logger.error('Failed to send email')
    throw e
  }
}

async function setupEc2PeerDiscovery() {
  if (!peers.ipAddresses) peers.ipAddresses = []

  if (process.env.USERBASE_DISABLE_PEER_DISCOVERY === '1') {
    logger.info('EC2 peer discovery disabled via USERBASE_DISABLE_PEER_DISCOVERY')
    return
  }

  const thisInstanceId = await thisEc2InstanceId()
  if (thisInstanceId) {
    const ec2 = new aws.EC2({ apiVersion: '2016-11-15', httpOptions: { agent: connection.httpsAgent } })

    // get the stack name used for all EC2's in the same scaling group
    const stackName = (await ec2.describeTags({
      Filters: [{ Name: 'resource-id', Values: [thisInstanceId] }]
    }).promise())
      .Tags
      .find(tag => tag.Key === 'aws:cloudformation:stack-name')
      .Value

    peers.ipAddresses = await getEc2Peers(ec2, stackName, thisInstanceId) || []

    // check for EC2 peers every 30 seconds
    setInterval(async function () {

      // if request to getEc2Peers() fails, don't change current list of peers
      peers.ipAddresses = await getEc2Peers(ec2, stackName, thisInstanceId) || peers.ipAddresses

    }, 30000)
  }
}

async function thisEc2InstanceId() {
  try {
    return await new Promise((resolve, reject) => {
      new aws.MetadataService({
        httpOptions: {
          timeout: 2000,
          maxRetries: 0
        }
      }).request('/latest/dynamic/instance-identity/document', function (err, data) {
        if (err) {
          reject(err)
          return
        }

        const instanceId = JSON.parse(data).instanceId
        logger.info('Running on EC2...')
        resolve(instanceId)
      })
      setTimeout(() => reject(new Error('timeout')), 5000)
    })
  } catch {
    logger.info('Not running on EC2...')
    return null
  }
}

async function getEc2Peers(ec2, stackName, thisInstanceId) {
  try {
    const ec2Peers = []

    const ec2Instances = await ec2.describeInstances({
      Filters: [{ Name: 'tag:aws:cloudformation:stack-name', Values: [stackName] }]
    }).promise()

    for (let i = 0; i < ec2Instances.Reservations.length; i++) {
      const instances = ec2Instances.Reservations[i].Instances

      for (let j = 0; j < instances.length; j++) {
        const instance = instances[j]

        if (instance.InstanceId !== thisInstanceId) {
          ec2Peers.push(instance.PrivateIpAddress)
        }
      }
    }

    return ec2Peers
  } catch (e) {
    logger.child({ err: e }).warn('Failed to discover ec2 peers')
    return null
  }
}

exports.setupEc2PeerDiscovery = setupEc2PeerDiscovery
