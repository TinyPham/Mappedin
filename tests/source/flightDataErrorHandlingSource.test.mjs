import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const serverSource = readFileSync(new URL('../../backend/server.ts', import.meta.url), 'utf8');
const flightRoutesPath = new URL('../../backend/flights/mapFlightRoutes.ts', import.meta.url);
const repositorySource = readFileSync(new URL('../../backend/flights/flightRepository.ts', import.meta.url), 'utf8');
const frontendSource = readFileSync(new URL('../../main/main-function/flightBoard.ts', import.meta.url), 'utf8');

function blockBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test('the map server registers the public flight routes after ACIS and before the model detail route', () => {
  const registration = blockBetween(serverSource, 'registerAcisFlightRoutes(app);', "app.get('/api/models/:uuid'");
  assert.match(registration, /registerMapFlightRoutes\(app\);/);
  assert.doesNotMatch(serverSource, /app\.get\('\/api\/flights(?:\/|')/);

  const flightRoutes = readFileSync(flightRoutesPath, 'utf8');
  assert.deepEqual(
    [...flightRoutes.matchAll(/app\.get\('([^']+)',\s*async\b/g)].map(match => match[1]),
    ['/api/flights', '/api/flights/:id/path', '/api/flights/:id/navigation-targets']
  );
});

test('flight list API returns a stable unavailable contract without SQL details', () => {
  const route = blockBetween(
    readFileSync(flightRoutesPath, 'utf8'),
    "app.get('/api/flights',",
    "app.get('/api/flights/:id/path'"
  );

  assert.match(route, /res\.status\(503\)\.json\(\{[\s\S]*code:\s*['"]FLIGHT_DATA_UNAVAILABLE['"]/);
  assert.doesNotMatch(route, /res\.status\(500\)\.json\(\{\s*error:\s*err\.message/);
});

test('flight repository measures stored procedure and mapping stages', () => {
  for (const stage of ['stored-procedure', 'gate-mapping', 'belt-mapping', 'checkin-mapping']) {
    assert.match(repositorySource, new RegExp(`measureFlightStage\\(\\s*['"]${stage}['"]`));
  }
});

test('flight modal shows a friendly localized message and never renders backend error text', () => {
  const loadFlights = blockBetween(
    frontendSource,
    'const loadFlights = async () =>',
    'const openModal = () =>'
  );

  assert.match(loadFlights, /TranslationManager\.t\(\s*['"]flight_data_unavailable['"]/);
  assert.doesNotMatch(loadFlights, /payload\?\.error/);
  assert.doesNotMatch(loadFlights, /error\.textContent\s*=\s*err\?\.message/);
});
