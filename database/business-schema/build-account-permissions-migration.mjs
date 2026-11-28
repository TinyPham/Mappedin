const [flag, identity, ...extra] = process.argv.slice(2);
const targets = {
    '--schema-rehearsal': {database:'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL',environment:'rehearsal'},
    '--production-rehearsal': {database:'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL',environment:'production'},
    '--production': {database:'MappedIn3DModels',environment:'production'}
};
const target=targets[flag];
if(!target||extra.length||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity??''))
    throw Error('Usage: node build-account-permissions-migration.mjs --schema-rehearsal|--production-rehearsal|--production <deployment UUID>');

process.stdout.write(`SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${target.database}'
    THROW 51970,'Exact reviewed database required for account permissions',1;
IF OBJECT_ID(N'dbo.DeploymentIdentity',N'U') IS NULL
    THROW 51971,'Apply the business schema migration first',1;
IF NOT EXISTS(SELECT 1 FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'${target.environment}'
    AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
    THROW 51971,'Deployment identity mismatch',1;
IF OBJECT_ID(N'dbo.AdminUsers',N'U') IS NULL
    OR (SELECT COUNT(*) FROM sys.tables WHERE NOT (schema_id=SCHEMA_ID(N'dbo') AND name IN (N'AdminUserPermissionAudit',N'StoreGroups',N'StoreGroupMembers',N'StoreAccessPlaceGrants',N'StoreAccessGroupGrants',N'StoreAccessAudit',N'ScopedCampaigns')))<>82
    THROW 51972,'Expected migrated business schema',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 51973,'Could not obtain migration lock',1;
    IF COL_LENGTH(N'dbo.AdminUsers',N'PermissionsJson') IS NULL
        ALTER TABLE dbo.AdminUsers ADD PermissionsJson nvarchar(4000) NULL;
    IF NOT EXISTS(SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID(N'dbo.AdminUsers') AND name=N'PermissionsJson'
        AND system_type_id=231 AND max_length=8000 AND is_nullable=1)
        THROW 51974,'Unexpected permissions column',1;
    IF OBJECT_ID(N'dbo.CK_AdminUsers_Permissions',N'C') IS NULL
        EXEC(N'ALTER TABLE dbo.AdminUsers WITH CHECK ADD CONSTRAINT CK_AdminUsers_Permissions CHECK (
            (Role COLLATE Latin1_General_100_BIN2=N''admin'' AND PermissionsJson IS NULL) OR
            (Role COLLATE Latin1_General_100_BIN2=N''operator'' AND PermissionsJson IS NOT NULL
              AND ISJSON(PermissionsJson)=1 AND LEFT(LTRIM(PermissionsJson),1)=N''[''))');
    IF NOT EXISTS(SELECT 1 FROM sys.check_constraints WHERE name=N'CK_AdminUsers_Permissions'
        AND parent_object_id=OBJECT_ID(N'dbo.AdminUsers') AND is_disabled=0 AND is_not_trusted=0)
        THROW 51974,'Account permissions constraint missing or untrusted',1;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
`);
