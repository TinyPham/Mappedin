-- Add the staging approval and one-shot scheduling workflow after WP05.
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51900, 'WP19 release approvals require the independent staging database', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction', @LockTimeout=15000;
    IF @lock < 0 THROW 51901, 'WP19 migration lock unavailable', 1;

    IF OBJECT_ID(N'dbo.PortalReleases',N'U') IS NULL OR OBJECT_ID(N'dbo.PortalReleaseOutbox',N'U') IS NULL
        THROW 51902, 'Install the WP05 staging release schema before WP19', 1;

    IF OBJECT_ID(N'dbo.PortalWp19ReleaseApprovals',N'U') IS NULL
        CREATE TABLE dbo.PortalWp19ReleaseApprovals (
            ApprovalId uniqueidentifier NOT NULL CONSTRAINT PK_PortalWp19ReleaseApprovals PRIMARY KEY,
            SiteId nvarchar(50) NOT NULL CONSTRAINT CK_Wp19Approvals_Site CHECK (SiteId=N'default'),
            ChannelId nvarchar(50) NOT NULL CONSTRAINT CK_Wp19Approvals_Channel CHECK (ChannelId IN(N'staging',N'internal-test')),
            CandidateReleaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleases(ReleaseId),
            ApprovalJson nvarchar(max) NOT NULL CONSTRAINT CK_Wp19Approvals_Json CHECK (ISJSON(ApprovalJson)=1),
            RequestSha256 char(64) NOT NULL CONSTRAINT CK_Wp19Approvals_Digest CHECK (LEN(RequestSha256)=64
                AND RequestSha256 COLLATE Latin1_General_100_BIN2 NOT LIKE '%[^0-9a-f]%'),
            ApprovedBy nvarchar(200) NOT NULL,
            Reason nvarchar(1000) NOT NULL,
            ApprovedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            Status nvarchar(10) NOT NULL DEFAULT N'approved',
            RunAt datetime2(3) NULL,
            ScheduledAt datetime2(3) NULL,
            ScheduledBy nvarchar(200) NULL,
            ClaimToken uniqueidentifier NULL,
            FinishedAt datetime2(3) NULL,
            FinishedBy nvarchar(200) NULL,
            AppliedReleaseId uniqueidentifier NULL REFERENCES dbo.PortalReleases(ReleaseId),
            AppliedEventId uniqueidentifier NULL REFERENCES dbo.PortalReleaseOutbox(EventId),
            RejectedCode nvarchar(64) NULL,
            CONSTRAINT CK_Wp19Approvals_Schedule CHECK (
                (Status=N'approved' AND RunAt IS NULL AND ScheduledAt IS NULL AND ScheduledBy IS NULL)
                OR (Status IN(N'scheduled',N'running',N'applied',N'rejected') AND RunAt IS NOT NULL
                    AND ScheduledAt IS NOT NULL AND ScheduledBy IS NOT NULL)
            ),
            CONSTRAINT CK_Wp19Approvals_Claim CHECK (
                (Status=N'running' AND ClaimToken IS NOT NULL) OR (Status<>N'running' AND ClaimToken IS NULL)
            ),
            CONSTRAINT CK_Wp19Approvals_Result CHECK (
                (Status=N'applied' AND AppliedReleaseId IS NOT NULL AND AppliedEventId IS NOT NULL AND RejectedCode IS NULL
                    AND FinishedAt IS NOT NULL AND FinishedBy IS NOT NULL)
                OR (Status=N'rejected' AND AppliedReleaseId IS NULL AND AppliedEventId IS NULL AND RejectedCode IS NOT NULL
                    AND FinishedAt IS NOT NULL AND FinishedBy IS NOT NULL)
                OR (Status IN(N'approved',N'scheduled',N'running') AND AppliedReleaseId IS NULL AND AppliedEventId IS NULL
                    AND RejectedCode IS NULL AND FinishedAt IS NULL AND FinishedBy IS NULL)
            )
        );
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK;
    THROW;
END CATCH;
