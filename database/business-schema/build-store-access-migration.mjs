const [flag, identity, ...extra] = process.argv.slice(2);
const targets = new Map([
    ['--schema-rehearsal', { database: 'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL', environment: 'rehearsal' }],
    ['--production-rehearsal', { database: 'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', environment: 'production' }],
    ['--production', { database: 'MappedIn3DModels', environment: 'production' }]
]);
const target = targets.get(flag);
if (!target || extra.length || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity ?? '')) {
    throw new Error('Usage: node build-store-access-migration.mjs --schema-rehearsal|--production-rehearsal|--production <deployment UUID>');
}

process.stdout.write(`SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${target.database}'
    THROW 51980,'Exact reviewed database required for store access',1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 51981,'Could not obtain store access migration lock',1;
    IF OBJECT_ID(N'dbo.DeploymentIdentity',N'U') IS NULL
        THROW 51982,'Apply the business schema migration first',1;
    IF NOT EXISTS(SELECT 1 FROM dbo.DeploymentIdentity WITH (HOLDLOCK)
        WHERE SingletonId=1 AND Environment COLLATE Latin1_General_100_BIN2=N'${target.environment}'
        AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
        THROW 51982,'Deployment identity mismatch',1;
    IF OBJECT_ID(N'dbo.PlaceRegistry',N'U') IS NULL OR OBJECT_ID(N'dbo.AdminUsers',N'U') IS NULL
        THROW 51983,'Place registry and account tables are required',1;

    IF COL_LENGTH(N'dbo.AdminUsers',N'PlaceAccessRestricted') IS NULL
        ALTER TABLE dbo.AdminUsers ADD PlaceAccessRestricted bit NOT NULL CONSTRAINT DF_AdminUsers_PlaceAccessRestricted DEFAULT (0);
    IF NOT EXISTS(SELECT 1 FROM sys.columns c JOIN sys.default_constraints d ON d.object_id=c.default_object_id
        WHERE c.object_id=OBJECT_ID(N'dbo.AdminUsers',N'U') AND c.name=N'PlaceAccessRestricted'
        AND c.system_type_id=104 AND c.is_nullable=0 AND c.is_computed=0
        AND REPLACE(REPLACE(d.definition,N'(',N''),N')',N'')=N'0')
        THROW 51984,'Unexpected account store restriction column',1;

    IF OBJECT_ID(N'dbo.StoreGroups',N'U') IS NULL
        CREATE TABLE dbo.StoreGroups (
            GroupId uniqueidentifier NOT NULL CONSTRAINT PK_StoreGroups PRIMARY KEY,
            Name nvarchar(120) NOT NULL CONSTRAINT UQ_StoreGroups_Name UNIQUE,
            Revision int NOT NULL CONSTRAINT CK_StoreGroups_Revision CHECK (Revision>0),
            CreatedAt datetime2(7) NOT NULL CONSTRAINT DF_StoreGroups_CreatedAt DEFAULT (SYSUTCDATETIME()),
            UpdatedAt datetime2(7) NOT NULL CONSTRAINT DF_StoreGroups_UpdatedAt DEFAULT (SYSUTCDATETIME()),
            CONSTRAINT CK_StoreGroups_Name CHECK (LEN(LTRIM(RTRIM(Name)))>0)
        );

    IF OBJECT_ID(N'dbo.StoreGroupMembers',N'U') IS NULL
        CREATE TABLE dbo.StoreGroupMembers (
            GroupId uniqueidentifier NOT NULL CONSTRAINT FK_StoreGroupMembers_Group REFERENCES dbo.StoreGroups(GroupId),
            PlaceId uniqueidentifier NOT NULL CONSTRAINT FK_StoreGroupMembers_Place REFERENCES dbo.PlaceRegistry(PlaceId),
            CONSTRAINT PK_StoreGroupMembers PRIMARY KEY (GroupId,PlaceId)
        );

    -- ActionMask bits: 1 place:edit, 2 campaign:submit, 4 campaign:publish. Zero grants view only.
    IF OBJECT_ID(N'dbo.StoreAccessPlaceGrants',N'U') IS NULL
        CREATE TABLE dbo.StoreAccessPlaceGrants (
            AccountId int NOT NULL CONSTRAINT FK_StoreAccessPlaceGrants_Account REFERENCES dbo.AdminUsers(Id) ON DELETE CASCADE,
            PlaceId uniqueidentifier NOT NULL CONSTRAINT FK_StoreAccessPlaceGrants_Place REFERENCES dbo.PlaceRegistry(PlaceId),
            ActionMask tinyint NOT NULL CONSTRAINT CK_StoreAccessPlaceGrants_Actions CHECK (ActionMask<=7),
            CONSTRAINT PK_StoreAccessPlaceGrants PRIMARY KEY (AccountId,PlaceId)
        );

    IF OBJECT_ID(N'dbo.StoreAccessGroupGrants',N'U') IS NULL
    BEGIN
        CREATE TABLE dbo.StoreAccessGroupGrants (
            AccountId int NOT NULL CONSTRAINT FK_StoreAccessGroupGrants_Account REFERENCES dbo.AdminUsers(Id) ON DELETE CASCADE,
            GroupId uniqueidentifier NOT NULL CONSTRAINT FK_StoreAccessGroupGrants_Group REFERENCES dbo.StoreGroups(GroupId),
            ActionMask tinyint NOT NULL CONSTRAINT CK_StoreAccessGroupGrants_Actions CHECK (ActionMask<=7),
            CONSTRAINT PK_StoreAccessGroupGrants PRIMARY KEY (AccountId,GroupId)
        );
        CREATE INDEX IX_StoreAccessGroupGrants_Group ON dbo.StoreAccessGroupGrants(GroupId,AccountId);
    END;

    IF OBJECT_ID(N'dbo.StoreAccessAudit',N'U') IS NULL
        CREATE TABLE dbo.StoreAccessAudit (
            Id bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_StoreAccessAudit PRIMARY KEY,
            ActorId int NOT NULL,
            AccountId int NULL,
            GroupId uniqueidentifier NULL,
            BeforeJson nvarchar(max) NULL,
            AfterJson nvarchar(max) NOT NULL,
            OccurredAt datetime2(7) NOT NULL CONSTRAINT DF_StoreAccessAudit_OccurredAt DEFAULT (SYSUTCDATETIME()),
            CONSTRAINT CK_StoreAccessAudit_Target CHECK (ActorId>0 AND (
                (AccountId IS NOT NULL AND AccountId>0 AND GroupId IS NULL AND BeforeJson IS NOT NULL)
                OR (AccountId IS NULL AND GroupId IS NOT NULL))),
            CONSTRAINT CK_StoreAccessAudit_Json CHECK (
                (BeforeJson IS NULL OR (ISJSON(BeforeJson)=1 AND LEFT(LTRIM(BeforeJson),1)=N'{'))
                AND ISJSON(AfterJson)=1 AND LEFT(LTRIM(AfterJson),1)=N'{')
        );

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
`);
