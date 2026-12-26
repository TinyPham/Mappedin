import { createJourneyPlaceSearch } from '../navigation/journeyPlaceSearch.js';
import { normalizeJourneyCoordinate, searchJourneyOutdoorPlaces } from '../navigation/fullJourneyRouting.js';
import { createJourneyLocationToggle } from './journeyLocationToggle.js';

/** @typedef {{role: 'origin' | 'destination' | 'stopover', index: number, shortcut?: Set<string>, shortcutKey?: string}} WayfindingSearchContext */
/** @typedef {import('../navigation/wayfindingSearchRules.js').WayfindingSearchResult} IndoorEntry */
/** @typedef {{latitude: number, longitude: number, name: string, label?: string}} OutdoorPlace */
/** @typedef {import('./journeyLocationToggle.js').LocationToggleState<WayfindingSearchContext>} LocationState */

/**
 * Owns the search and GPS sessions shared by the directions fields. The map
 * supplies the indoor data and applies selections to its route.
 * @param {{
 *   findIndoor: (query: string, context: WayfindingSearchContext) => IndoorEntry[],
 *   getApiKey: () => string,
 *   onChoose: (value: unknown, context: WayfindingSearchContext, fromGps: boolean) => void,
 *   renderResults: (
 *     result: import('../navigation/journeyPlaceSearch.js').JourneySearchResult<WayfindingSearchContext, IndoorEntry, OutdoorPlace>,
 *     actions: {choose: (value: unknown) => void, useLocation: () => void, locationState: LocationState, missingKey: boolean}
 *   ) => void,
 *   isSearchLocked?: (context: WayfindingSearchContext) => boolean,
 *   isLocationLocked?: (context: WayfindingSearchContext) => boolean,
 *   onLocationChange?: (state: LocationState) => void,
 *   onLocationStatus?: (message: string) => void,
 *   geolocation?: Pick<Geolocation, 'getCurrentPosition'>,
 *   lookupOutdoor?: (query: string, options: {apiKey: string, signal: AbortSignal}) => Promise<OutdoorPlace[]>,
 *   delayMs?: number,
 * }} options
 */
export function createWayfindingSearchController({
  findIndoor, getApiKey, onChoose, renderResults, isSearchLocked, isLocationLocked,
  onLocationChange, onLocationStatus, geolocation, lookupOutdoor = searchJourneyOutdoorPlaces, delayMs,
}) {
  /** @param {unknown} value @param {WayfindingSearchContext} context @param {boolean} fromGps */
  function choose(value, context, fromGps) {
    if (!fromGps) location.cancel();
    placeSearch.cancel();
    onChoose(value, context, fromGps);
  }

  const location = createJourneyLocationToggle({
    geolocation,
    isLocked: isLocationLocked,
    onChoose: (value, context) => choose(value, context, true),
    onChange: onLocationChange,
    onStatus: onLocationStatus,
  });

  const placeSearch = createJourneyPlaceSearch({
    delayMs,
    findIndoor,
    searchOutdoor(query, { signal }) {
      const parts = query.split(',');
      const point = parts.length === 2
        ? normalizeJourneyCoordinate({ latitude: parts[0], longitude: parts[1] })
        : null;
      if (point) return [{ ...point, name: 'Vị trí theo tọa độ', label: 'Vị trí theo tọa độ' }];
      const apiKey = getApiKey();
      return apiKey ? lookupOutdoor(query, { apiKey, signal }) : [];
    },
    onResults(result) {
      renderResults(result, {
        choose: value => choose(value, result.context, false),
        useLocation: () => location.toggle(result.context),
        locationState: location.getState(),
        missingKey: !getApiKey(),
      });
    },
  });

  return Object.freeze({
    /** @param {string} query @param {WayfindingSearchContext} context */
    search(query, context, edited = false) {
      const gpsState = location.getState();
      if (edited || (gpsState.enabled &&
        (gpsState.context?.role !== context.role || gpsState.context?.index !== context.index))) {
        location.cancel();
      }
      if (!isSearchLocked?.(context)) placeSearch.search(query, context);
    },
    cancelSearch: placeSearch.cancel,
    cancelLocation: location.cancel,
    getLocationState: location.getState,
  });
}
