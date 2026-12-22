-- Run with scripts/syncGroundFloor.mjs. Keep internal identities, history and release snapshots intact.
SET XACT_ABORT ON;
SET NOCOUNT ON;
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
DECLARE @old nvarchar(100) = N'm_dae8f26a40f6017f', @new nvarchar(100) = N'm_ac567aa0069af653';
DECLARE @ids TABLE (previous nvarchar(100) PRIMARY KEY, currentId nvarchar(100) UNIQUE NOT NULL);
INSERT @ids SELECT [key],value FROM OPENJSON(@changes) WHERE [key] <> @old;
IF JSON_VALUE(@changes, '$.m_dae8f26a40f6017f') <> @new OR (SELECT COUNT(*) FROM @ids) <> 145
    THROW 51000, 'Unexpected T1 mapping', 1;

BEGIN TRANSACTION;
IF (SELECT COUNT(*) FROM dbo.Translation_Floors WHERE FloorCode='GF' AND MappedinId IN (@old,@new)) <> 1
    OR EXISTS (SELECT 1 FROM dbo.Translation_Floors WHERE MappedinId IN (@old,@new) AND FloorCode <> 'GF')
    THROW 51001, 'Unknown or ambiguous ground floor', 1;
IF EXISTS (SELECT 1 FROM dbo.AreaList a JOIN @ids i ON a.MappedinID=i.previous
           WHERE a.FloorID IS NULL OR a.FloorID NOT IN (@old,@new))
    OR EXISTS (SELECT 1 FROM dbo.AreaList a JOIN @ids i ON a.MappedinID=i.previous
               JOIN dbo.AreaList b ON b.MappedinID=i.currentId)
    THROW 51002, 'Conflicting map objects', 1;

UPDATE dbo.Translation_Floors SET MappedinId=@new WHERE MappedinId=@old AND FloorCode='GF';
UPDATE dbo.Models3D SET FloorId=@new WHERE FloorId=@old;
DECLARE @models int=@@ROWCOUNT;
UPDATE dbo.LocationAsset SET FloorId=@new WHERE FloorId=@old;
UPDATE dbo.KioskDevices SET FloorId=@new WHERE FloorId=@old;
UPDATE k SET OriginMappedinID=i.currentId FROM dbo.KioskDevices k JOIN @ids i ON k.OriginMappedinID=i.previous;
UPDATE dbo.FloorRegistry SET LegacyFloorKey=@new WHERE LegacyFloorKey=@old;
UPDATE dbo.FloorBindingVersions SET SourceFloorKey=@new WHERE SourceFloorKey=@old AND ReleaseState='published';

-- The canonical version 1 read compares the source JSON and geometry with AreaList.
UPDATE c SET ContentJson=JSON_MODIFY(JSON_MODIFY(c.ContentJson,'$.FloorID',@new),
                                    '$.MappedinID',COALESCE(i.currentId,a.MappedinID))
FROM dbo.PlaceContentVersions c
JOIN dbo.PlaceRegistry p ON p.PlaceId=c.PlaceId
JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
LEFT JOIN @ids i ON a.MappedinID=i.previous
WHERE a.FloorID=@old AND c.VersionNo=1 AND c.ReleaseState='published'
  AND JSON_VALUE(c.ContentJson,'$.FloorID')=@old AND JSON_VALUE(c.ContentJson,'$.MappedinID')=a.MappedinID;
DECLARE @content int=@@ROWCOUNT;
UPDATE g SET SourceMappedinID=i.currentId FROM dbo.GeometryBindingVersions g
JOIN @ids i ON i.previous=g.SourceMappedinID WHERE g.IsCurrent=1;
UPDATE m SET SourceMappedinID=i.currentId,
    CandidateRowsJson=REPLACE(REPLACE(m.CandidateRowsJson,@old,@new),i.previous,i.currentId)
FROM dbo.MapSourceConflicts m JOIN @ids i ON i.previous=m.SourceMappedinID;
UPDATE v SET MappedinID=i.currentId FROM dbo.AreaVisualOverrides v JOIN @ids i ON v.MappedinID=i.previous;
UPDATE c SET MappedinID=i.currentId FROM dbo.AreaColorOverrides c JOIN @ids i ON c.MappedinID=i.previous;
UPDATE g SET MappedinID=i.currentId FROM dbo.FlightGateNavigationMap g JOIN @ids i ON g.MappedinID=i.previous;
DECLARE @gates int=@@ROWCOUNT;
UPDATE a SET FloorID=@new, MappedinID=COALESCE(i.currentId,a.MappedinID)
FROM dbo.AreaList a LEFT JOIN @ids i ON i.previous=a.MappedinID WHERE a.FloorID=@old;
DECLARE @areas int=@@ROWCOUNT;

IF EXISTS (SELECT 1 FROM dbo.AreaList a JOIN dbo.PlaceRegistry p ON p.LegacyAreaListID=a.AreaListID
    JOIN dbo.GeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
    JOIN dbo.FloorRegistry f ON f.FloorId=g.FloorId
    JOIN dbo.PlaceContentVersions c ON c.PlaceId=p.PlaceId AND c.SourceArtifactId=g.SourceArtifactId
       AND c.VersionNo=1 AND c.ReleaseState='published'
    WHERE a.FloorID=@new AND (g.SourceMappedinID<>a.MappedinID OR f.LegacyFloorKey<>@new
      OR JSON_VALUE(c.ContentJson,'$.FloorID')<>@new OR JSON_VALUE(c.ContentJson,'$.MappedinID')<>a.MappedinID))
    THROW 51003, 'Inconsistent place bindings after migration', 1;
SELECT @areas AS areas, @models AS models, @content AS placeContent, @gates AS gates;
IF @apply=1 COMMIT TRANSACTION ELSE ROLLBACK TRANSACTION;
