-- WP03 review workflow: only additive operator metadata on independent STG.
-- Run with explicit database MappedIn3DModels_STG, never via application .env DB_NAME.
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET ARITHABORT ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET NUMERIC_ROUNDABORT OFF;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 51200, 'WP03 review migration requires independent MappedIn3DModels_STG', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP03:operator-review:v1',
        @LockMode=N'Exclusive', @LockOwner=N'Transaction', @LockTimeout=30000;
    IF @lock<0 THROW 51201, 'WP03 review migration lock unavailable', 1;
    IF OBJECT_ID(N'dbo.PortalPlaceRegistry',N'U') IS NULL
       OR OBJECT_ID(N'dbo.PortalSourceArtifacts',N'U') IS NULL
       OR OBJECT_ID(N'dbo.PortalFloorRegistry',N'U') IS NULL
        THROW 51202, 'WP03 place/floor migration must be applied first', 1;

    IF OBJECT_ID(N'dbo.PortalReviewCases',N'U') IS NULL
        CREATE TABLE dbo.PortalReviewCases (
            ReviewCaseId uniqueidentifier NOT NULL CONSTRAINT PK_PortalReviewCases PRIMARY KEY DEFAULT NEWID(),
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            CaseKey char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
            CaseType nvarchar(30) NOT NULL CONSTRAINT CK_PortalReviewCases_Type
                CHECK (CaseType IN (N'duplicate_id',N'orphan_reference',N'missing_floor',N'category_optional')),
            EntityKey nvarchar(450) NOT NULL,
            EvidenceHash char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
            SnapshotJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalReviewCases_Snapshot CHECK(ISJSON(SnapshotJson)=1),
            IsOpen bit NOT NULL CONSTRAINT DF_PortalReviewCases_Open DEFAULT 1,
            ReviewState nvarchar(20) NOT NULL CONSTRAINT DF_PortalReviewCases_State DEFAULT N'pending'
                CONSTRAINT CK_PortalReviewCases_State CHECK (ReviewState IN (N'pending',N'proposed',N'approved',N'stale')),
            CreatedAt datetime2(3) NOT NULL CONSTRAINT DF_PortalReviewCases_Created DEFAULT SYSUTCDATETIME(),
            UpdatedAt datetime2(3) NOT NULL CONSTRAINT DF_PortalReviewCases_Updated DEFAULT SYSUTCDATETIME(),
            CONSTRAINT UQ_PortalReviewCases_SourceKey UNIQUE(SourceArtifactId,CaseKey)
        );

    IF OBJECT_ID(N'dbo.PortalReviewDecisions',N'U') IS NULL
        CREATE TABLE dbo.PortalReviewDecisions (
            DecisionId uniqueidentifier NOT NULL CONSTRAINT PK_PortalReviewDecisions PRIMARY KEY DEFAULT NEWID(),
            ReviewCaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReviewCases(ReviewCaseId),
            VersionNo int NOT NULL CHECK(VersionNo>0),
            EvidenceHash char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
            DecisionAction nvarchar(40) NOT NULL,
            DecisionJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalReviewDecisions_Decision CHECK(ISJSON(DecisionJson)=1),
            EvidenceRef nvarchar(500) NOT NULL,
            Rationale nvarchar(2000) NOT NULL,
            Reviewer nvarchar(200) NOT NULL,
            DecisionState nvarchar(20) NOT NULL CONSTRAINT DF_PortalReviewDecisions_State DEFAULT N'proposed'
                CONSTRAINT CK_PortalReviewDecisions_State CHECK (DecisionState IN (N'proposed',N'approved',N'rejected',N'superseded')),
            ProposedAt datetime2(3) NOT NULL CONSTRAINT DF_PortalReviewDecisions_Proposed DEFAULT SYSUTCDATETIME(),
            DecidedBy nvarchar(200) NULL,
            DecidedAt datetime2(3) NULL,
            DecisionDispositionReason nvarchar(2000) NULL,
            CONSTRAINT UQ_PortalReviewDecisions_Version UNIQUE(ReviewCaseId,VersionNo),
            CONSTRAINT CK_PortalReviewDecisions_Actor CHECK (
                DecidedBy IS NULL OR LOWER(DecidedBy)<>LOWER(Reviewer))
        );

    IF COL_LENGTH(N'dbo.PortalReviewDecisions',N'DecisionDispositionReason') IS NULL
        ALTER TABLE dbo.PortalReviewDecisions ADD DecisionDispositionReason nvarchar(2000) NULL;

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalReviewDecisions')
                   AND name=N'UX_PortalReviewDecisions_Proposed')
        CREATE UNIQUE INDEX UX_PortalReviewDecisions_Proposed
            ON dbo.PortalReviewDecisions(ReviewCaseId) WHERE DecisionState=N'proposed';

    -- An approved historical decision is append-only: source drift is recorded
    -- by changing the review case, never by rewriting its approved decision.
    EXEC(N'CREATE OR ALTER TRIGGER dbo.trg_PortalReviewDecisions_Immutable
          ON dbo.PortalReviewDecisions AFTER INSERT, UPDATE, DELETE AS BEGIN
            SET NOCOUNT ON;
            IF EXISTS(SELECT 1 FROM inserted i LEFT JOIN deleted d ON d.DecisionId=i.DecisionId
                      WHERE d.DecisionId IS NULL AND
                        (i.DecisionState<>N''proposed'' OR i.DecidedBy IS NOT NULL
                         OR i.DecidedAt IS NOT NULL OR i.DecisionDispositionReason IS NOT NULL))
                THROW 51205, ''New WP03 decisions must start as proposed'', 1;
            IF EXISTS(SELECT 1 FROM deleted WHERE DecisionState=N''approved'')
                THROW 51203, ''Approved WP03 decisions are immutable'', 1;
            IF EXISTS(SELECT 1 FROM deleted d LEFT JOIN inserted i ON i.DecisionId=d.DecisionId
                      WHERE i.DecisionId IS NULL OR d.DecisionState<>N''proposed''
                         OR i.DecisionState NOT IN (N''approved'',N''rejected'',N''superseded'')
                         OR i.ReviewCaseId<>d.ReviewCaseId OR i.VersionNo<>d.VersionNo
                         OR i.ProposedAt<>d.ProposedAt
                         OR d.EvidenceHash<>i.EvidenceHash OR d.DecisionJson<>i.DecisionJson
                         OR d.Reviewer<>i.Reviewer OR d.EvidenceRef<>i.EvidenceRef
                         OR d.Rationale<>i.Rationale OR d.DecisionAction<>i.DecisionAction
                         OR (i.DecisionState IN (N''approved'',N''rejected'')
                             AND (NULLIF(LTRIM(RTRIM(i.DecidedBy)),N'''') IS NULL OR i.DecidedAt IS NULL))
                         OR (i.DecisionState=N''rejected''
                             AND NULLIF(LTRIM(RTRIM(i.DecisionDispositionReason)),N'''') IS NULL)
                         OR (i.DecisionState<>N''rejected'' AND i.DecisionDispositionReason IS NOT NULL)
                         OR (i.DecisionState=N''superseded''
                             AND (i.DecidedBy IS NOT NULL OR i.DecidedAt IS NOT NULL)))
                THROW 51204, ''WP03 decisions may only transition from proposed without editing evidence'', 1;
            IF EXISTS(SELECT 1 FROM inserted i JOIN deleted d ON d.DecisionId=i.DecisionId
                      JOIN dbo.PortalReviewCases c ON c.ReviewCaseId=i.ReviewCaseId
                      WHERE i.DecisionState=N''approved''
                        AND (c.IsOpen=0 OR c.ReviewState<>N''proposed'' OR c.EvidenceHash<>i.EvidenceHash))
                THROW 51206, ''WP03 approval requires current open proposed case evidence'', 1;
          END');

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

SELECT DB_NAME() AS database_name,
       (SELECT COUNT(*) FROM dbo.PortalReviewCases) AS review_cases,
       (SELECT COUNT(*) FROM dbo.PortalReviewDecisions) AS review_decisions;
