# Databases: environments, migrations, backup and restore

## Environments

| Environment | Selected by | Variable | Rules enforced in `config/database.js` |
| --- | --- | --- | --- |
| development | default | `DEV_MONGO_URI` (default `127.0.0.1:27018/camx_dev`) | local host only, name ends in `_dev` |
| test | `npm test` | `TEST_MONGO_URI` (no default) | local host only, name ends in `_test` |
| staging | `APP_ENV=staging`, `NODE_ENV=production` | `STAGING_MONGO_URI` | name contains `staging`, must differ from `MONGO_URI` |
| production | `NODE_ENV=production` | `MONGO_URI` | name must not look like a dev, test or staging database |

`npm run dev`, `npm test` and `npm run db:seed` never read `MONGO_URI`. **A production host must set `NODE_ENV=production`**; without it the server looks for a local database and stops.

Use a different database user for each shared environment. The production application user needs `readWrite` on its own database only. Create a separate `read` user for inspections and a separate user with index rights for migrations.

## Local database

```bash
npm run db:local     # uses the installed mongod; or: docker compose up -d
npm run db:seed      # invented sample data; add -- --reset to start again
npm run dev
```

## Schema and index changes

Staging and production never create collections or indexes on their own (`autoIndex` and `autoCreate` are off). On start, the server logs an error listing any missing index.

1. Take a backup (below).
2. `npm run db:migrate -- --env production` prints the plan. It is read-only, and reports duplicate values that would block a unique index.
3. `npm run db:migrate -- --env production --apply --confirm <database>` creates what is missing. It never drops indexes or changes documents.
4. Deploy the new version. Run step 3 on staging first.

`npm run db:inspect -- --env production` prints collections, estimated document counts and indexes using read commands only.

## Backup and restore

Atlas M10 and larger have continuous backups; check that they are enabled. On smaller tiers, or before a migration, use the MongoDB Database Tools with a `read` user. Keep the URI in a config file so it does not appear in the process list:

```bash
# backup.yaml contains:  uri: mongodb+srv://...
mongodump --config backup.yaml --archive=camx-2026-01-31.gz --gzip
```

Backups contain customer data: store them encrypted, limit access, and delete them on a schedule.

Prove a backup works by restoring it into a scratch database, never over production:

```bash
mongorestore --uri "mongodb://127.0.0.1:27018/?replicaSet=rs0" --archive=camx-2026-01-31.gz --gzip --nsFrom "camxlk.*" --nsTo "camx_restore_dev.*"
```

Restoring over production means stopping the application first, restoring into a new database, checking it, then pointing `MONGO_URI` at it. The old database stays untouched as the way back.
