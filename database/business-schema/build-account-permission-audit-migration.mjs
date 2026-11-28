const [mode, identity, ...extra] = process.argv.slice(2);
const targets = new Map([
    ['--schema-rehearsal', { database: 'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL', environment: 'rehearsal' }],
    ['--production-rehearsal', { database: 'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', environment: 'production' }],
    ['--production', { database: 'MappedIn3DModels', environment: 'production' }]
]);
const target = targets.get(mode);
if (!target || extra.length || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity ?? '')) {
    throw new Error('Usage: node build-account-permission-audit-migration.mjs --schema-rehearsal|--production-rehearsal|--production <deployment UUID>');
}

process.stdout.write(`SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${target.database}'
    THROW 51975,'Exact reviewed database required for account permission audit',1;
IF OBJECT_ID(N'dbo.DeploymentIdentity',N'U') IS NULL
    THROW 51976,'Apply the business schema migration first',1;
IF NOT EXISTS(SELECT 1 FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'${target.environment}'
    AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
    THROW 51976,'Deployment identity mismatch',1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 51977,'Could not obtain migration lock',1;
    IF NOT EXISTS(SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID(N'dbo.AdminUsers',N'U') AND name=N'PermissionsJson'
        AND system_type_id=231 AND max_length=8000 AND is_nullable=1)
        OR NOT EXISTS(SELECT 1 FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID(N'dbo.AdminUsers',N'U')
            AND name=N'CK_AdminUsers_Permissions' AND is_disabled=0 AND is_not_trusted=0)
        THROW 51978,'Apply the reviewed account permissions migration first',1;

    IF OBJECT_ID(N'dbo.AdminUserPermissionAudit',N'U') IS NULL
    BEGIN
        -- Account IDs are retained as historical values, including after account removal.
        CREATE TABLE dbo.AdminUserPermissionAudit (
            Id int IDENTITY(1,1) NOT NULL CONSTRAINT PK_AdminUserPermissionAudit PRIMARY KEY,
            ActorId int NOT NULL,
            TargetId int NOT NULL,
            EventType nvarchar(7) COLLATE Latin1_General_100_BIN2 NOT NULL,
            OccurredAt datetime2(7) NOT NULL CONSTRAINT DF_AdminUserPermissionAudit_OccurredAt DEFAULT (SYSUTCDATETIME()),
            BeforePermissionsJson nvarchar(4000) NOT NULL,
            AfterPermissionsJson nvarchar(4000) NOT NULL,
            CONSTRAINT CK_AdminUserPermissionAudit_AccountIds CHECK (ActorId>0 AND TargetId>0),
            CONSTRAINT CK_AdminUserPermissionAudit_Permissions CHECK (
                ISJSON(BeforePermissionsJson)=1 AND LEFT(LTRIM(BeforePermissionsJson),1)=N'['
                AND ISJSON(AfterPermissionsJson)=1 AND LEFT(LTRIM(AfterPermissionsJson),1)=N'['),
            CONSTRAINT CK_AdminUserPermissionAudit_EventType CHECK (
                (EventType=N'initial' AND BeforePermissionsJson=N'[]') OR
                (EventType=N'change' AND BeforePermissionsJson COLLATE Latin1_General_100_BIN2 <> AfterPermissionsJson))
        );
        CREATE INDEX IX_AdminUserPermissionAudit_TargetId_Id ON dbo.AdminUserPermissionAudit(TargetId, Id DESC);
    END;

    DECLARE @auditId int=OBJECT_ID(N'dbo.AdminUserPermissionAudit',N'U');
    IF (SELECT COUNT(*) FROM sys.columns WHERE object_id=@auditId AND is_nullable=0 AND (
            (name=N'Id' AND system_type_id=56 AND is_identity=1)
            OR (name IN (N'ActorId',N'TargetId') AND system_type_id=56)
            OR (name=N'EventType' AND system_type_id=231 AND max_length=14)
            OR (name=N'OccurredAt' AND system_type_id=42 AND scale=7)
            OR (name IN (N'BeforePermissionsJson',N'AfterPermissionsJson') AND system_type_id=231 AND max_length=8000)
        ))<>7
        OR NOT EXISTS(SELECT 1 FROM sys.default_constraints WHERE parent_object_id=@auditId
            AND name=N'DF_AdminUserPermissionAudit_OccurredAt')
        OR (SELECT COUNT(*) FROM sys.check_constraints WHERE parent_object_id=@auditId
            AND name IN (N'CK_AdminUserPermissionAudit_AccountIds',N'CK_AdminUserPermissionAudit_Permissions',N'CK_AdminUserPermissionAudit_EventType')
            AND is_disabled=0 AND is_not_trusted=0)<>3
        OR NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=@auditId AND name=N'PK_AdminUserPermissionAudit'
            AND is_primary_key=1 AND is_disabled=0)
        OR NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=@auditId AND name=N'IX_AdminUserPermissionAudit_TargetId_Id'
            AND is_disabled=0)
        THROW 51979,'Unexpected account permission audit schema',1;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
`);
