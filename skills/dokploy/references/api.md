# Dokploy API cheatsheet

Instance: `http://deployment.home.flashba.ng:3000` (Dokploy **v0.30.7**). **58 routers live.** This file is the map so you rarely need to probe blindly.

## Auth & transport

- Base URL + key from `~/.claude/credentials/dokploy` (`DOKPLOY_BASE_URL`, `DOKPLOY_API_KEY`).
- Header: `x-api-key: <key>`.
- tRPC-shaped at `/api/trpc/<router>.<procedure>`.
- Queries (reads): `GET ?input={"json": <input>}`. Mutations (writes): `POST` body `{"json": <input>}`.
- Responses unwrap as `body.result.data.json`. Wrong path → `No procedure found on path "x.y"`. Wrong input → a `zodError` listing required fields.
- Full spec is fetchable live: `raw settings.getOpenApiDocument` (604 paths).

## Prefer the helper commands

Most day-to-day operations are now **first-class commands** in `scripts/dokploy.mjs`, you do NOT need `raw` for them. Run the script with no args for the full list. Reach for `raw`/`raw-mutation` only for the niche routers below.

## Naming gotchas (why a raw call 404s)

- **Most routers have NO `.all`.** Only these expose an unscoped list: `project`, `destination`, `server`, `registry`, `notification`, `sshKey`, `certificates`, `dnsProvider`, `network`, `customRole`, `organization`, `user`, `auditLog`, `gitProvider(.getAll)`, `ai(.getAll)`.
- Apps/composes/DBs are read **only** via `.one` (by id) or `.search`. Enumerate them by walking `project.all` → `environments[]` (the helper's `services` does this).
- Plurals: router is **`volumeBackups`** (not volumeBackup), **`redirects`** (not redirect), **`sshKey`** (not ssh-key).
- Git provider reads: `github.githubProviders`, `gitlab.gitlabProviders`, `bitbucket.bitbucketProviders`, `gitea.giteaProviders`, umbrella `gitProvider.getAll`.
- Deployments: `deployment.all` needs `applicationId`; composes use `deployment.allByCompose`; generic `deployment.allByType({id,type})`.

## Router → procedure map

`<db>` = one of postgres|mariadb|mysql|mongo|redis|libsql. `<idField>` = `<router>Id` (application→applicationId, compose→composeId, postgres→postgresId, …).

### project
`all` · `one({projectId})` · `search` · `homeStats` · `allForPermissions` · `create({name})` · `update({projectId})` · `remove({projectId})` · `duplicate({sourceEnvironmentId,name})`

### environment
`byProjectId({projectId})` · `one({environmentId})` · `search` · `create({name,projectId})` · `update({environmentId})` [set `env`] · `duplicate({environmentId,name})` · `remove({environmentId})`

### application (32 procs)
Reads: `one` ⚠ · `readLogs` · `readAppMonitoring({appName})` · `readTraefikConfig` · `search`
Lifecycle: `create({name,environmentId})` · `update` · `delete` · `deploy` · `redeploy` · `start` · `stop` · `reload({appName,applicationId})` · `markRunning`
Config: `saveEnvironment({applicationId,env,...})` · `saveBuildType` · `saveDockerProvider` · `saveGithubProvider` · `saveGitlabProvider` · `saveBitbucketProvider` · `saveGiteaProvider` · `saveGitProvider` · `disconnectGitProvider` · `updateTraefikConfig` · `refreshToken` · `move({applicationId,targetEnvironmentId})`
Housekeeping: `cleanQueues` · `clearDeployments` · `killBuild` · `cancelDeployment` · `deployNginxQuickstart`

### compose (31 procs)
Reads: `one` ⚠ · `readLogs({composeId,containerId})` · `loadServices` · `loadMountsByService` · `getConvertedCompose` · `getDefaultCommand` · `templates` · `getTags` · `search`
Lifecycle: `create({name,environmentId})` · `update` · `delete({composeId,deleteVolumes})` · `deploy` · `redeploy` · `start` · `stop`
Config: `saveEnvironment({composeId,env})` · `deployTemplate({environmentId,id})` · `import` · `previewTemplate` · `processTemplate` · `isolatedDeployment` · `randomizeCompose` · `fetchSourceType` · `move` · plus clean/kill/cancel/refresh/disconnect.

### `<db>`, postgres / mariadb / mysql / mongo / redis / libsql (~16 procs each)
Reads: `one({<idField>})` ⚠ passwords+env · `readLogs` · `search` (not libsql)
Lifecycle: `create` · `update` · `remove` · `deploy` · `start` · `stop` · `rebuild` · `reload({<idField>,appName})` · `changeStatus({<idField>,applicationStatus})`
Config: `changePassword({<idField>,password})` (not libsql) · `saveEnvironment({<idField>,env})` · `saveExternalPort` (libsql: `saveExternalPorts`) · `move`
**create inputs:** pg/maria/mysql → `name,databaseName,databaseUser,databasePassword,environmentId` · mongo → `name,environmentId,databaseUser,databasePassword` · redis → `name,databasePassword,environmentId` · libsql → `name,appName,dockerImage,environmentId,description,databaseUser,databasePassword,sqldNode,sqldPrimaryUrl,enableNamespaces,serverId`.

### backup
`one({backupId})` · `listBackupFiles({destinationId,search})` · `create({schedule,prefix,destinationId,database,databaseType})` · `update({backupId,...,keepLatestCount,serviceName,metadata})` · `remove({backupId})` · `manualBackup{Postgres,MySql,Mariadb,Mongo,Libsql,Compose,WebServer}({backupId})`

### destination
`all` ⚠secretAccessKey · `one` ⚠ · `create({name,provider,accessKey,bucket,region,endpoint,secretAccessKey})` · `update` · `remove` · `testConnection`

### domain
`byApplicationId({applicationId})` · `byComposeId({composeId})` · `one({domainId})` · `canGenerateTraefikMeDomains({serverId})` · `create({host,...})` · `update` · `delete({domainId})` · `toggleEnable` · `generateDomain({appName})` · `validateDomain`

### deployment
`all({applicationId})` · `allByCompose({composeId})` · `allByServer({serverId})` · `allByType({id,type})` · `allCentralized` · `queueList` · `readLogs({deploymentId})` · `killProcess({deploymentId})` · `removeDeployment({deploymentId})`

### overview
`services` · `domains` · `backups`, all read, no input. Powers the helper's `status` board.

### server
Reads: `all` · `one({serverId})` · `count` · `buildServers` · `withSSHKey` ⚠ · `getServices({serverId})` · `security({serverId})` · `getServerMetrics({url,token,dataPoints})` · `publicIp` · `getServerTime`. Writes: `create` · `update` · `remove` · `setup` · `setupMonitoring` · `updateBuildsConcurrency`.

### notification (41 procs)
`all` ⚠nested · `one({notificationId})` · `getEmailProviders`. Per channel (Slack/Telegram/Discord/Email/Gotify/Ntfy/Pushover/Teams/Mattermost/Lark/Resend/Custom): `create*` · `update*` · `test*Connection`. Plus `remove`.

### volumeBackups
`list({id,volumeBackupType})` · `one({volumeBackupId})` · `create({name,volumeName,prefix,cronExpression,destinationId})` · `update` · `delete` · `runManually({volumeBackupId})`

### smaller routers
- **mounts:** `one` · `allNamedByApplicationId({applicationId})` · `listByServiceId({serviceType,serviceId})` · `create({type,mountPath,serviceId})` · `update` · `remove`
- **port:** `one` · `create({publishedPort,publishMode,targetPort,protocol,applicationId})` · `update` · `delete`
- **redirects:** `one` · `create({regex,replacement,permanent,applicationId})` · `update` · `delete`
- **security:** `one` · `create({applicationId,username,password})` · `update` · `delete`
- **registry:** `all` ⚠password · `one` ⚠ · `create` · `update` · `remove` · `testRegistry` · `testRegistryById`
- **schedule:** `list({id,scheduleType})` · `one` · `create({name,cronExpression,command})` · `update` · `delete` · `runManually`
- **previewDeployment:** `all({applicationId})` · `one` · `delete` · `redeploy`
- **settings:** `getDokployVersion` · `health` · `checkInfrastructureHealth` · `getDockerDiskUsage` · `getTraefikPorts` · `readTraefikConfig` · `getOpenApiDocument` · `getIp`
- **docker / dockerVolume / dockerImage / dockerDiskUsage / network / swarm / cluster:** rich reads, `docker.getContainers` · `docker.getServerHealth` · `dockerVolume.getVolumes` · `dockerImage.getImages` · `dockerDiskUsage.getDiskUsage` · `network.all`
- **git providers:** `gitProvider.getAll` ⚠ · `github.githubProviders`/`getGithubRepositories`/`getGithubBranches` (+gitlab/bitbucket/gitea variants)
- **sshKey:** `all` ⚠privateKey · `one` · `allForApps` · create/update/remove/generate
- **ai:** `getAll` ⚠apiKey · `get` · `getModels` · `getCustomProviders`
- **identity/RBAC:** `user.*` · `organization.*` · `customRole.*` · `sso.*` · `scim.*`
- **niche/enterprise:** `certificates` · `dnsProvider` · `vaultProvider` · `forwardAuth` · `patch` · `rollback` · `tag` · `auditLog` · `licenseKey` · `stripe` · `whitelabeling` · `admin`

## ⚠ Endpoints that return SECRETS

The helper applies a **recursive redactor** (masks any field matching `secret|password|privateKey|apiKey|token|webhookUrl|clientSecret|accessKey|…`) AND scrubs secret-looking `KEY=value` lines inside `env`/`buildArgs`/`composeFile` blobs. So helper output is safe to show in chat. The endpoints that carry secrets:

| Endpoint | Secret |
|---|---|
| `destination.all`/`.one` | secretAccessKey, accessKey |
| `sshKey.all`/`.one`, `server.withSSHKey` | privateKey |
| `registry.all`/`.one` | password |
| `ai.getAll`/`.get` | apiKey |
| `<db>.one` (all 6) | databasePassword, databaseRootPassword, env |
| `application.one` | env, buildSecrets, previewEnv, password, refreshToken |
| `compose.one` | env, composeFile, refreshToken |
| `notification.*` | nested webhookUrl/botToken/smtpPassword/apiKey |
| `gitProvider.getAll`, `github.one`, … | githubAppPrivateKey, clientSecret, accessToken |
| `dnsProvider.*`, `vaultProvider.*` | provider tokens |

**Only** if you use `raw ... --raw-secrets` do you get plaintext, never paste that to chat.

## Discovering something not listed here

```bash
node scripts/dokploy.mjs raw <router>.<procedure> '{}'   # read the zod error → required fields
node scripts/dokploy.mjs raw settings.getOpenApiDocument  # the whole live spec
```

## Conventions

- IDs are short opaque strings (e.g. `Li8mbyjwN_PvjR8tT0rMf`), stable.
- `appName` = the slug used in Docker container names and the S3 backup prefix. Only on detail responses.
- Statuses: `idle` (not deployed), `running` (in progress), `done` (healthy), `error` (last deploy failed).
- Cron = standard 5-field (`0 2 * * *` = 02:00 UTC daily).
