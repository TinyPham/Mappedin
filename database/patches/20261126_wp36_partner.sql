SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52300,'Partner trial requires the independent staging database.',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52301,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Proposals',N'U') IS NULL THROW 52302,'Apply Portal V3 migrations first.',1;
    IF OBJECT_ID(N'dbo.PortalV3PartnerAccess',N'U') IS NULL
        CREATE TABLE dbo.PortalV3PartnerAccess (
            SiteId nvarchar(50) NOT NULL, PrincipalId uniqueidentifier NOT NULL, PartnerId uniqueidentifier NOT NULL,
            TokenHash char(64) NOT NULL, Status varchar(12) NOT NULL CHECK(Status IN ('active','revoked')),
            ExpiresAt datetime2(3) NOT NULL, Revision int NOT NULL CHECK(Revision>0),
            PlacesJson nvarchar(max) NOT NULL CHECK(ISJSON(PlacesJson)=1), AssetsJson nvarchar(max) NOT NULL CHECK(ISJSON(AssetsJson)=1),
            UpdatedBy nvarchar(200) NOT NULL, UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,PrincipalId), UNIQUE(SiteId,TokenHash)
        );
    IF OBJECT_ID(N'dbo.PortalV3PartnerProposals',N'U') IS NULL
        CREATE TABLE dbo.PortalV3PartnerProposals (
            SiteId nvarchar(50) NOT NULL, ProposalId uniqueidentifier NOT NULL, PrincipalId uniqueidentifier NOT NULL,
            PartnerId uniqueidentifier NOT NULL, PlaceId uniqueidentifier NOT NULL, SourceHash char(64) NOT NULL,
            Revision int NOT NULL CHECK(Revision>0), StateJson nvarchar(max) NOT NULL CHECK(ISJSON(StateJson)=1),
            PayloadJson nvarchar(max) NOT NULL CHECK(ISJSON(PayloadJson)=1), UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,ProposalId), FOREIGN KEY(SiteId,PrincipalId) REFERENCES dbo.PortalV3PartnerAccess(SiteId,PrincipalId)
        );
    -- Nullable for trial rows created before reviewer attribution and baseline capture.
    IF COL_LENGTH(N'dbo.PortalV3PartnerAccess',N'IssuedByStaffId') IS NULL
        ALTER TABLE dbo.PortalV3PartnerAccess ADD IssuedByStaffId int NULL;
    IF COL_LENGTH(N'dbo.PortalV3PartnerProposals',N'BaseJson') IS NULL
        ALTER TABLE dbo.PortalV3PartnerProposals ADD BaseJson nvarchar(max) NULL
            CONSTRAINT CK_PortalV3PartnerProposals_BaseJson CHECK(ISJSON(BaseJson)=1);
    IF COL_LENGTH(N'dbo.PortalV3PartnerProposals',N'ReviewNote') IS NULL
        ALTER TABLE dbo.PortalV3PartnerProposals ADD ReviewNote nvarchar(500) NULL;
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3PartnerProposals') AND name=N'IX_PortalV3PartnerProposals_Principal')
        CREATE INDEX IX_PortalV3PartnerProposals_Principal ON dbo.PortalV3PartnerProposals(SiteId,PrincipalId,UpdatedAt DESC);
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3PartnerProposals') AND name=N'IX_PortalV3PartnerProposals_Review')
        CREATE INDEX IX_PortalV3PartnerProposals_Review ON dbo.PortalV3PartnerProposals(SiteId,UpdatedAt DESC,ProposalId);
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

