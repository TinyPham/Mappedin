const [mode, identity, ...extra] = process.argv.slice(2);
const targets = new Map([
    ['--schema-rehearsal', ['MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL', 'rehearsal']],
    ['--production-rehearsal', ['MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', 'production']],
    ['--production', ['MappedIn3DModels', 'production']]
]);
const target = targets.get(mode);
if (!target || extra.length || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity ?? '')) {
    throw Error('Usage: node build-store-campaign-migration.mjs --schema-rehearsal|--production-rehearsal|--production <deployment UUID>');
}
const [database, environment] = target;
process.stdout.write(`SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${database}'
    THROW 51985,'Exact reviewed database required for store campaigns',1;
IF OBJECT_ID(N'dbo.DeploymentIdentity',N'U') IS NULL
    THROW 51986,'Apply the business schema migration first',1;
IF NOT EXISTS (SELECT 1 FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'${environment}'
    AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
    THROW 51986,'Deployment identity mismatch',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 51987,'Could not obtain migration lock',1;
    IF COL_LENGTH(N'dbo.AdminUsers',N'PlaceAccessRestricted') IS NULL OR OBJECT_ID(N'dbo.StoreGroups',N'U') IS NULL
        THROW 51988,'Apply the store access migration first',1;
    IF OBJECT_ID(N'dbo.ScopedCampaigns',N'U') IS NULL
    BEGIN
        CREATE TABLE dbo.ScopedCampaigns (
            SiteId nvarchar(50) NOT NULL,
            CampaignId uniqueidentifier NOT NULL,
            Revision int NOT NULL,
            Status varchar(9) COLLATE Latin1_General_100_BIN2 NOT NULL,
            ValueJson nvarchar(max) NOT NULL,
            SubmittedBy int NOT NULL,
            PublishedRevision int NULL,
            PublishedJson nvarchar(max) NULL,
            UpdatedAt datetime2 NOT NULL CONSTRAINT DF_ScopedCampaigns_UpdatedAt DEFAULT SYSUTCDATETIME(),
            CONSTRAINT PK_ScopedCampaigns PRIMARY KEY (SiteId, CampaignId),
            CONSTRAINT CK_ScopedCampaigns_Status CHECK (Status IN ('pending','published','rejected') AND Revision>0 AND SubmittedBy>0),
            CONSTRAINT CK_ScopedCampaigns_Value CHECK (ISJSON(ValueJson)=1 AND LEFT(LTRIM(ValueJson),1)=N'{'),
            CONSTRAINT CK_ScopedCampaigns_Published CHECK (
                (PublishedRevision IS NULL AND PublishedJson IS NULL AND Status<>'published') OR
                (PublishedRevision IS NOT NULL AND PublishedJson IS NOT NULL AND ISJSON(PublishedJson)=1
                  AND LEFT(LTRIM(PublishedJson),1)=N'{' AND PublishedRevision BETWEEN 1 AND Revision
                  AND (Status<>'published' OR PublishedRevision=Revision)))
        );
        CREATE INDEX IX_ScopedCampaigns_Published ON dbo.ScopedCampaigns(SiteId,CampaignId) WHERE PublishedRevision IS NOT NULL;
    END;
    IF (SELECT COUNT(*) FROM sys.columns WHERE object_id=OBJECT_ID(N'dbo.ScopedCampaigns') AND name IN
        (N'SiteId',N'CampaignId',N'Revision',N'Status',N'ValueJson',N'SubmittedBy',N'PublishedRevision',N'PublishedJson',N'UpdatedAt'))<>9
        OR (SELECT COUNT(*) FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID(N'dbo.ScopedCampaigns')
            AND name IN(N'CK_ScopedCampaigns_Status',N'CK_ScopedCampaigns_Value',N'CK_ScopedCampaigns_Published')
            AND is_disabled=0 AND is_not_trusted=0)<>3
        THROW 51989,'Unexpected store campaign schema',1;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;
`);
