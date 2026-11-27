SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51100, 'WP10 requires the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51101, 'WP10 migration could not acquire the site lock', 1;

-- WP10 draft state only. Baseline taxonomy and classifications have no writes.
IF OBJECT_ID(N'dbo.PortalCategoryPlanningHead',N'U') IS NULL
    CREATE TABLE dbo.PortalCategoryPlanningHead (
        SiteId nvarchar(50) NOT NULL PRIMARY KEY CHECK (SiteId=N'default'),
        Revision int NOT NULL CHECK (Revision>=1),
        DocumentJson nvarchar(max) NOT NULL CHECK (ISJSON(DocumentJson)=1),
        DocumentSha256 char(64) NOT NULL
    );

IF OBJECT_ID(N'dbo.PortalCategoryPlanningAudit',N'U') IS NULL
    CREATE TABLE dbo.PortalCategoryPlanningAudit (
        SiteId nvarchar(50) NOT NULL REFERENCES dbo.PortalCategoryPlanningHead(SiteId),
        Revision int NOT NULL CHECK (Revision>=1),
        RequestId uniqueidentifier NOT NULL,
        RequestSha256 char(64) NOT NULL,
        DocumentJson nvarchar(max) NOT NULL CHECK (ISJSON(DocumentJson)=1),
        DocumentSha256 char(64) NOT NULL,
        DeltaJson nvarchar(max) NOT NULL CHECK (ISJSON(DeltaJson)=1),
        Actor nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalCategoryPlanningAudit PRIMARY KEY (SiteId,Revision),
        CONSTRAINT UQ_PortalCategoryPlanningAudit_Request UNIQUE (SiteId,RequestId)
    );
COMMIT TRANSACTION;
