# Portal V2/V3 — production readiness and database migration

The administration service supports an explicitly selected target. Its V2/V3 routes manage versioned content, configuration and service records. The existing public airport map and flight service have a separate runtime and remain in service during the cutover.

| Target | Exact database | Purpose |
|---|---|---|
| `independent` | `MappedIn3DModels_PORTAL` | Independent internal validation |
| `rehearsal` | `MappedIn3DModels_PORTAL_REHEARSAL` | Restore and migration rehearsal using the source backup |
| `production` | `MappedIn3DModels` | Official administration after approved cutover |

## Database readiness, 27 November 2026

The source database was backed up using a full copy-only backup with checksum. Restore verification succeeded, and the restored rehearsal database passed all 27 ordered migrations plus the deployment identity marker, an idempotent rerun, and integrity checks. Source and staging contained different legacy records, so the official source remained authoritative.

The reviewed production migration was then applied to `MappedIn3DModels`. All 28 batches succeeded, bringing the official database from 20 to 84 tables. Binary fingerprints of every original table were unchanged. Table and column metadata matched the migrated rehearsal database, the production identity marker was verified, and `DBCC CHECKDB` completed without errors. No staging records or sample releases were imported. Backup files and detailed migration evidence remain in restricted local storage.
## Backup and migration sequence

1. DBA takes a full backup of `MappedIn3DModels` with checksum and records its backup location and time. Protect the backup and validate it with `RESTORE VERIFYONLY`; also perform a real restore. Back up the associated asset storage and deployment configuration securely.
2. Restore the backup to `MappedIn3DModels_PORTAL_REHEARSAL` on an isolated environment. Give rehearsal a separate deployment UUID, credential, asset volume and HTTPS origin.
3. Generate the offline review plan with `node scripts/planPortalOperationalMigration.mjs --plan-rehearsal <rehearsal-uuid>`. Its marker and 27 ordered SQL batches are pinned to the target and hashed. Review SQL and permissions, execute the marker and batches in order on rehearsal, record all results, verify schema and preserved legacy data, run functional and rollback tests. Rehearsal must never point at the live map service.
4. After rehearsal succeeds, obtain DBA and application-owner cutover approval and a maintenance window. Generate a fresh plan with `node scripts/planPortalOperationalMigration.mjs --plan-production <production-uuid>`. Review its hashes and target. Apply the marker and reviewed batches using a separately authorized migration account only during the approved window. Revoke elevated privileges after migration. If any step fails, stop, assess partial migration state, and use the approved recovery plan.
5. Validate the official schema, legacy data, administrator access and public map before enabling the new service. No runtime startup applies migrations automatically. Keep the source SQL patch files unchanged so test scripts remain isolated.

## Runtime configuration

Use a dedicated least-privilege SQL login restricted to the chosen database, a trusted SQL Server TLS certificate, separate persistent asset storage and a dedicated JWT secret. The SQL marker and `.portal-deployment-id` in the dedicated asset directory must contain the same deployment UUID. Store secrets outside Git.

Supply `PORTAL_OPERATIONAL_ENABLED=1`, `PORTAL_DEPLOYMENT_TARGET=rehearsal` or `production`, `PORTAL_DB_SERVER`, `PORTAL_DB_USER`, `PORTAL_DB_PASSWORD`, `PORTAL_DEPLOYMENT_ID`, `PORTAL_JWT_SECRET`, `PORTAL_ASSET_ROOT`, `PORTAL_HTTPS_ORIGIN` and optionally `PORTAL_PORT` (default 3107). For production only, set `PORTAL_PRODUCTION_ACTIVATION=approved` after backup and rehearsal approval. Optionally provide the distinct HTTPS origin of the existing public map as `PORTAL_LEGACY_ORIGIN` for map-editor and kiosk-launch links. The legacy service retains its own authentication and permissions.

Build the frontend and backend. Run `npm run portal:operational -- --check` for schema and identity preflight. Then start `npm run portal:operational` behind an approved local reverse proxy. The listener binds to `127.0.0.2`. The reverse proxy must terminate HTTPS, preserve the configured host and overwrite forwarded protocol headers. Expose health checks only to monitoring. The existing `render-start` command continues to start the legacy public service. Merely pushing Git does not enable the new administration runtime.

## Acceptance boundary

### Verification recorded on 27 November 2026

- The full local Portal check exited successfully after both builds and the sequential V2/V3 integration checks. V2 completed 61 automated check groups, including 729 passing test cases and one platform-dependent symlink test skipped. WP22 operational acceptance is tracked separately from these automated results.
- V3 passed 195 tests with zero failures or skips. The isolated SQL/browser integration returned every required evidence flag for WP23–WP42, including REST Pull ordering, durable provider reconciliation, hotel availability, booking fixtures, templates and unified navigation. The source and protected staging fingerprints were unchanged and fixtures were removed.
- The built-browser tests in `tests/e2e/wp02AdminPortalBrowser.test.mjs` and `tests/e2e/wp11ModelPreviewBuiltBrowser.test.mjs` cover production sidebar/capabilities, mobile layout, simulated kiosk creation and configuration persistence, and isolated 3D model preview including publication-read failure. No installed physical kiosk is required for this software test. Actual device installation and venue acceptance may follow when the devices are available.
- The filtered release snapshot built successfully for both frontend and backend. SQL migration and integrity verification passed against both the restored rehearsal and official database. New test-only scripts, generated reports and local credentials are excluded from the release.

Rehearsal verified the database migration and preservation of source records. Production runtime activation still requires a dedicated SQL login, trusted TLS, persistent asset storage and an HTTPS reverse proxy. Authentication and deployment smoke checks must run against that configured runtime. Live provider transport, public V3 runtime writes, booking fulfillment, partner trial, engagement fixtures and background scheduling remain disabled in the administration runtime. Integrate actual upstream contracts and validate the public versioned-release reader, kiosk/map handoff, monitoring and rollback before the corresponding public cutover. Inspect Git changes and deployment triggers before publishing; do not include local logs, backups, credentials or unrelated uncommitted changes.
