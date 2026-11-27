-- WP03 expand-only migration. Invoke with sqlcmd -d MappedIn3DModels_STG -b.
-- Never silently reclassify a legacy AreaList row as physical/service or merge duplicates.
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
SET ANSI_PADDING ON;
SET ANSI_WARNINGS ON;
SET ARITHABORT ON;
SET CONCAT_NULL_YIELDS_NULL ON;
SET NUMERIC_ROUNDABORT OFF;
IF DB_NAME() <> N'MappedIn3DModels_STG'
    THROW 51000, 'WP03 migration is authorized only on MappedIn3DModels_STG', 1;

BEGIN TRY
    BEGIN TRANSACTION;

    -- Serialize migrations invoked by separate staging operators/processes.
    -- The lock is released with this transaction on both commit and rollback.
    DECLARE @migrationLock int;
    EXEC @migrationLock = sys.sp_getapplock
        @Resource=N'WP03:place-floor-registry:v1',
        @LockMode=N'Exclusive',
        @LockOwner=N'Transaction',
        @LockTimeout=30000;
    IF @migrationLock < 0 THROW 51001, 'Unable to acquire WP03 staging migration lock', 1;

    IF OBJECT_ID(N'dbo.PortalSourceArtifacts', N'U') IS NULL
        CREATE TABLE dbo.PortalSourceArtifacts (
            SourceArtifactId uniqueidentifier NOT NULL CONSTRAINT PK_PortalSourceArtifacts PRIMARY KEY DEFAULT NEWID(),
            SourceKey nvarchar(150) NOT NULL CONSTRAINT UQ_PortalSourceArtifacts_SourceKey UNIQUE,
            SourceKind nvarchar(32) NOT NULL CONSTRAINT CK_PortalSourceArtifacts_Kind CHECK (SourceKind IN (N'legacy_unknown',N'mappedin_import')),
            IsPublished bit NOT NULL CONSTRAINT DF_PortalSourceArtifacts_Published DEFAULT 1,
            CreatedAt datetime2 NOT NULL CONSTRAINT DF_PortalSourceArtifacts_Created DEFAULT SYSUTCDATETIME()
        );
    IF NOT EXISTS (SELECT 1 FROM dbo.PortalSourceArtifacts WITH (UPDLOCK,HOLDLOCK) WHERE SourceKey=N'legacy-import:v1')
        INSERT dbo.PortalSourceArtifacts(SourceKey, SourceKind, IsPublished)
        VALUES (N'legacy-import:v1', N'legacy_unknown', 1);
    DECLARE @artifact uniqueidentifier = (SELECT SourceArtifactId FROM dbo.PortalSourceArtifacts WHERE SourceKey=N'legacy-import:v1');

    IF OBJECT_ID(N'dbo.PortalPlaceRegistry', N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceRegistry (
            PlaceId uniqueidentifier NOT NULL CONSTRAINT PK_PortalPlaceRegistry PRIMARY KEY DEFAULT NEWID(),
            LegacyAreaListID int NOT NULL CONSTRAINT UQ_PortalPlaceRegistry_Legacy UNIQUE,
            IdentityKind nvarchar(24) NOT NULL CONSTRAINT DF_PortalPlaceRegistry_Kind DEFAULT N'legacy_unknown'
                CONSTRAINT CK_PortalPlaceRegistry_Kind CHECK (IdentityKind IN (N'legacy_unknown',N'physical',N'service')),
            Lifecycle nvarchar(20) NOT NULL CONSTRAINT DF_PortalPlaceRegistry_Lifecycle DEFAULT N'published'
                CONSTRAINT CK_PortalPlaceRegistry_Lifecycle CHECK (Lifecycle IN (N'published',N'draft',N'retired')),
            CreatedAt datetime2 NOT NULL CONSTRAINT DF_PortalPlaceRegistry_Created DEFAULT SYSUTCDATETIME(),
            CONSTRAINT FK_PortalPlaceRegistry_AreaList FOREIGN KEY (LegacyAreaListID) REFERENCES dbo.AreaList(AreaListID)
        );

    IF OBJECT_ID(N'dbo.PortalFloorRegistry', N'U') IS NULL
        CREATE TABLE dbo.PortalFloorRegistry (
            FloorId uniqueidentifier NOT NULL CONSTRAINT PK_PortalFloorRegistry PRIMARY KEY DEFAULT NEWID(),
            LegacyFloorKey nvarchar(100) NOT NULL CONSTRAINT UQ_PortalFloorRegistry_Key UNIQUE,
            Lifecycle nvarchar(20) NOT NULL CONSTRAINT DF_PortalFloorRegistry_Lifecycle DEFAULT N'published'
                CONSTRAINT CK_PortalFloorRegistry_Lifecycle CHECK (Lifecycle IN (N'published',N'draft',N'retired')),
            CreatedAt datetime2 NOT NULL CONSTRAINT DF_PortalFloorRegistry_Created DEFAULT SYSUTCDATETIME()
        );

    IF OBJECT_ID(N'dbo.PortalFloorBindingVersions', N'U') IS NULL
        CREATE TABLE dbo.PortalFloorBindingVersions (
            BindingVersionId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_PortalFloorBindingVersions PRIMARY KEY,
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            FloorId uniqueidentifier NOT NULL REFERENCES dbo.PortalFloorRegistry(FloorId),
            SourceFloorKey nvarchar(100) NOT NULL,
            VersionNo int NOT NULL CONSTRAINT DF_PortalFloorBindingVersions_Version DEFAULT 1,
            ReleaseState nvarchar(20) NOT NULL CONSTRAINT DF_PortalFloorBindingVersions_State DEFAULT N'published',
            CONSTRAINT UQ_PortalFloorBindingVersions_Version UNIQUE (SourceArtifactId,FloorId,VersionNo),
            CONSTRAINT UQ_PortalFloorBindingVersions_Source UNIQUE (SourceArtifactId,SourceFloorKey,VersionNo)
        );

    IF OBJECT_ID(N'dbo.PortalGeometryBindingVersions', N'U') IS NULL
        CREATE TABLE dbo.PortalGeometryBindingVersions (
            BindingVersionId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_PortalGeometryBindingVersions PRIMARY KEY,
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            PlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            FloorId uniqueidentifier NULL REFERENCES dbo.PortalFloorRegistry(FloorId),
            SourceAreaListID int NOT NULL,
            SourceMappedinID nvarchar(100) NULL,
            VersionNo int NOT NULL CONSTRAINT DF_PortalGeometryBindingVersions_Version DEFAULT 1,
            IsCurrent bit NOT NULL CONSTRAINT DF_PortalGeometryBindingVersions_Current DEFAULT 1,
            ReleaseState nvarchar(20) NOT NULL CONSTRAINT DF_PortalGeometryBindingVersions_State DEFAULT N'published',
            CONSTRAINT UQ_PortalGeometryBindingVersions_PlaceVersion UNIQUE (SourceArtifactId,PlaceId,VersionNo),
            CONSTRAINT UQ_PortalGeometryBindingVersions_LegacyVersion UNIQUE (SourceArtifactId,SourceAreaListID,VersionNo),
            CONSTRAINT FK_PortalGeometryBindingVersions_AreaList FOREIGN KEY (SourceAreaListID) REFERENCES dbo.AreaList(AreaListID)
        );
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalGeometryBindingVersions') AND name=N'UX_PortalGeometryBindingVersions_Current')
        CREATE UNIQUE INDEX UX_PortalGeometryBindingVersions_Current
        ON dbo.PortalGeometryBindingVersions(SourceArtifactId,PlaceId) WHERE IsCurrent=1;

    IF OBJECT_ID(N'dbo.PortalPlaceContentVersions', N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceContentVersions (
            ContentVersionId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_PortalPlaceContentVersions PRIMARY KEY,
            PlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            VersionNo int NOT NULL,
            ReleaseState nvarchar(20) NOT NULL,
            ContentJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalPlaceContentVersions_Json CHECK (ISJSON(ContentJson)=1),
            CONSTRAINT UQ_PortalPlaceContentVersions_Version UNIQUE (PlaceId,VersionNo)
        );
    IF OBJECT_ID(N'dbo.PortalPlaceClassificationVersions', N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceClassificationVersions (
            ClassificationVersionId bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_PortalPlaceClassificationVersions PRIMARY KEY,
            PlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            VersionNo int NOT NULL,
            ReleaseState nvarchar(20) NOT NULL,
            AssignmentsJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalPlaceClassificationVersions_Json CHECK (ISJSON(AssignmentsJson)=1),
            CONSTRAINT UQ_PortalPlaceClassificationVersions_Version UNIQUE (PlaceId,VersionNo)
        );

    IF OBJECT_ID(N'dbo.PortalOccupancyBindings', N'U') IS NULL
        CREATE TABLE dbo.PortalOccupancyBindings (
            OccupancyId uniqueidentifier NOT NULL CONSTRAINT PK_PortalOccupancyBindings PRIMARY KEY DEFAULT NEWID(),
            ServicePlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            PhysicalPlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            VersionNo int NOT NULL,
            IsCurrent bit NOT NULL DEFAULT 0,
            CONSTRAINT CK_PortalOccupancyBindings_Different CHECK (ServicePlaceId<>PhysicalPlaceId),
            CONSTRAINT UQ_PortalOccupancyBindings_Version UNIQUE (SourceArtifactId,ServicePlaceId,VersionNo)
        );
    IF OBJECT_ID(N'dbo.PortalPhysicalRestrictions', N'U') IS NULL
        CREATE TABLE dbo.PortalPhysicalRestrictions (
            RestrictionId uniqueidentifier NOT NULL CONSTRAINT PK_PortalPhysicalRestrictions PRIMARY KEY DEFAULT NEWID(),
            PhysicalPlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            RestrictionType nvarchar(40) NOT NULL,
            Reason nvarchar(1000) NULL,
            IsActive bit NOT NULL DEFAULT 1,
            CreatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME()
        );

    IF OBJECT_ID(N'dbo.PortalSourceIdentityConflicts', N'U') IS NULL
        CREATE TABLE dbo.PortalSourceIdentityConflicts (
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            SourceMappedinID nvarchar(100) NOT NULL,
            DistinctAreaListCount int NOT NULL,
            CandidateRowsJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalSourceIdentityConflicts_Json CHECK (ISJSON(CandidateRowsJson)=1),
            ResolutionState nvarchar(20) NOT NULL DEFAULT N'pending',
            CONSTRAINT PK_PortalSourceIdentityConflicts PRIMARY KEY (SourceArtifactId,SourceMappedinID)
        );

    -- An unclassified legacy row is never allowed to acquire an occupancy or
    -- a physical closure merely because it shares a source Mappedin ID.
    IF OBJECT_ID(N'dbo.trg_PortalOccupancyBindings_Roles', N'TR') IS NULL
        EXEC(N'
        CREATE TRIGGER dbo.trg_PortalOccupancyBindings_Roles
        ON dbo.PortalOccupancyBindings AFTER INSERT, UPDATE
        AS BEGIN
            SET NOCOUNT ON;
            IF EXISTS (
                SELECT 1 FROM inserted i
                JOIN dbo.PortalPlaceRegistry s ON s.PlaceId=i.ServicePlaceId
                JOIN dbo.PortalPlaceRegistry p ON p.PlaceId=i.PhysicalPlaceId
                WHERE s.IdentityKind<>N''service'' OR p.IdentityKind<>N''physical''
                   OR NOT EXISTS (
                        SELECT 1 FROM dbo.PortalGeometryBindingVersions g
                        WHERE g.SourceArtifactId=i.SourceArtifactId
                          AND g.PlaceId=i.PhysicalPlaceId AND g.IsCurrent=1
                   )
            ) THROW 51008, ''Occupancy needs an explicit service, physical place and source-scoped physical binding'', 1;
        END');

    IF OBJECT_ID(N'dbo.trg_PortalPhysicalRestrictions_Role', N'TR') IS NULL
        EXEC(N'
        CREATE TRIGGER dbo.trg_PortalPhysicalRestrictions_Role
        ON dbo.PortalPhysicalRestrictions AFTER INSERT, UPDATE
        AS BEGIN
            SET NOCOUNT ON;
            IF EXISTS (
                SELECT 1 FROM inserted i
                JOIN dbo.PortalPlaceRegistry p ON p.PlaceId=i.PhysicalPlaceId
                WHERE p.IdentityKind<>N''physical''
            ) THROW 51009, ''Physical restrictions cannot be attached to a service or unclassified place'', 1;
        END');

    IF OBJECT_ID(N'dbo.trg_PortalPlaceRegistry_RoleReferences', N'TR') IS NULL
        EXEC(N'
        CREATE TRIGGER dbo.trg_PortalPlaceRegistry_RoleReferences
        ON dbo.PortalPlaceRegistry AFTER UPDATE
        AS BEGIN
            SET NOCOUNT ON;
            IF UPDATE(IdentityKind) AND EXISTS (
                SELECT 1 FROM inserted p WHERE
                    (p.IdentityKind<>N''service'' AND EXISTS
                        (SELECT 1 FROM dbo.PortalOccupancyBindings o WHERE o.ServicePlaceId=p.PlaceId))
                    OR
                    (p.IdentityKind<>N''physical'' AND (
                        EXISTS (SELECT 1 FROM dbo.PortalOccupancyBindings o WHERE o.PhysicalPlaceId=p.PlaceId)
                        OR EXISTS (SELECT 1 FROM dbo.PortalPhysicalRestrictions r WHERE r.PhysicalPlaceId=p.PlaceId)
                    ))
            ) THROW 51010, ''Identity kind is referenced by occupancy or a physical restriction'', 1;
        END');

    INSERT dbo.PortalPlaceRegistry(LegacyAreaListID,IdentityKind,Lifecycle)
    SELECT a.AreaListID,N'legacy_unknown',N'published'
    FROM dbo.AreaList a WHERE NOT EXISTS (
        SELECT 1 FROM dbo.PortalPlaceRegistry p WITH (UPDLOCK,HOLDLOCK) WHERE p.LegacyAreaListID=a.AreaListID
    );

    ;WITH SourceFloors AS (
        SELECT NULLIF(LTRIM(RTRIM(FloorID)),N'') AS k FROM dbo.AreaList
        UNION SELECT NULLIF(LTRIM(RTRIM(CONVERT(nvarchar(100),MappedinId))),N'') FROM dbo.Translation_Floors
        UNION SELECT NULLIF(LTRIM(RTRIM(FloorId)),N'') FROM dbo.Models3D
        UNION SELECT NULLIF(LTRIM(RTRIM(FloorId)),N'') FROM dbo.KioskDevices
    )
    INSERT dbo.PortalFloorRegistry(LegacyFloorKey,Lifecycle)
    SELECT k,N'published' FROM SourceFloors s WHERE k IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM dbo.PortalFloorRegistry f WITH (UPDLOCK,HOLDLOCK) WHERE f.LegacyFloorKey=s.k
    );

    INSERT dbo.PortalFloorBindingVersions(SourceArtifactId,FloorId,SourceFloorKey,VersionNo,ReleaseState)
    SELECT @artifact,f.FloorId,f.LegacyFloorKey,1,N'published'
    FROM dbo.PortalFloorRegistry f WHERE NOT EXISTS (
        SELECT 1 FROM dbo.PortalFloorBindingVersions b WHERE b.SourceArtifactId=@artifact AND b.FloorId=f.FloorId AND b.VersionNo=1
    );

    INSERT dbo.PortalGeometryBindingVersions(SourceArtifactId,PlaceId,FloorId,SourceAreaListID,SourceMappedinID,VersionNo,IsCurrent,ReleaseState)
    SELECT @artifact,p.PlaceId,f.FloorId,a.AreaListID,a.MappedinID,1,1,N'published'
    FROM dbo.PortalPlaceRegistry p JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
    LEFT JOIN dbo.PortalFloorRegistry f ON f.LegacyFloorKey=NULLIF(LTRIM(RTRIM(a.FloorID)),N'')
    WHERE NOT EXISTS (SELECT 1 FROM dbo.PortalGeometryBindingVersions b WHERE b.SourceArtifactId=@artifact AND b.PlaceId=p.PlaceId AND b.VersionNo=1);

    INSERT dbo.PortalPlaceContentVersions(PlaceId,SourceArtifactId,VersionNo,ReleaseState,ContentJson)
    SELECT p.PlaceId,@artifact,1,N'published',
        (SELECT a.AreaListID,a.MappedinID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,a.FloorID,
                i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                i.UIImageUrl,i.MappedinImageUrl,i.RunUrl,i.Phone,i.OpeningHours,
                i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO
         FOR JSON PATH,WITHOUT_ARRAY_WRAPPER,INCLUDE_NULL_VALUES)
    FROM dbo.PortalPlaceRegistry p JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
    LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
    WHERE NOT EXISTS (SELECT 1 FROM dbo.PortalPlaceContentVersions c WHERE c.PlaceId=p.PlaceId AND c.VersionNo=1);

    INSERT dbo.PortalPlaceClassificationVersions(PlaceId,SourceArtifactId,VersionNo,ReleaseState,AssignmentsJson)
    SELECT p.PlaceId,@artifact,1,N'published',
        COALESCE((SELECT ac.AssignmentID,ac.SubCategoryID FROM dbo.AreaCategory ac
                  WHERE ac.AreaListID=p.LegacyAreaListID FOR JSON PATH),N'[]')
    FROM dbo.PortalPlaceRegistry p
    WHERE NOT EXISTS (SELECT 1 FROM dbo.PortalPlaceClassificationVersions c WHERE c.PlaceId=p.PlaceId AND c.VersionNo=1);

    INSERT dbo.PortalSourceIdentityConflicts(SourceArtifactId,SourceMappedinID,DistinctAreaListCount,CandidateRowsJson)
    SELECT @artifact,d.MappedinID,d.Total,
        (SELECT a.AreaListID,a.MappedinID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,a.FloorID,
                i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                i.UIImageUrl,i.MappedinImageUrl,i.RunUrl,i.Phone,i.OpeningHours,
                (SELECT ac.AssignmentID,ac.SubCategoryID FROM dbo.AreaCategory ac WHERE ac.AreaListID=a.AreaListID FOR JSON PATH) AS CategoryAssignments
         FROM dbo.AreaList a LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
         WHERE a.MappedinID=d.MappedinID ORDER BY a.AreaListID FOR JSON PATH,INCLUDE_NULL_VALUES)
    FROM (SELECT MappedinID,COUNT(*) Total FROM dbo.AreaList WHERE MappedinID IS NOT NULL GROUP BY MappedinID HAVING COUNT(*)>1) d
    WHERE NOT EXISTS (SELECT 1 FROM dbo.PortalSourceIdentityConflicts c WHERE c.SourceArtifactId=@artifact AND c.SourceMappedinID=d.MappedinID);

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

SELECT DB_NAME() AS database_name,
       (SELECT COUNT(*) FROM dbo.PortalPlaceRegistry) AS place_count,
       (SELECT COUNT(*) FROM dbo.PortalFloorRegistry) AS floor_count,
       (SELECT COUNT(*) FROM dbo.PortalGeometryBindingVersions) AS geometry_binding_count,
       (SELECT COUNT(*) FROM dbo.PortalPlaceContentVersions) AS published_content_count,
       (SELECT COUNT(*) FROM dbo.PortalSourceIdentityConflicts WHERE ResolutionState=N'pending') AS unresolved_duplicate_ids,
       (SELECT COUNT(*) FROM dbo.PortalOccupancyBindings) AS occupancy_not_inferred;
