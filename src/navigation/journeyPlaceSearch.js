/**
 * @template Context, IndoorEntry, OutdoorPlace
 * @typedef {{query: string, context: Context, indoor: IndoorEntry[], outdoor: OutdoorPlace[], pending: boolean, error: boolean}}
 *   JourneySearchResult
 */

/**
 * One versioned search session across origin, destination and all stopover fields.
 * @template Context, IndoorEntry, OutdoorPlace
 * @param {{
 *   findIndoor?: (query: string, context: Context) => IndoorEntry[],
 *   searchOutdoor?: (query: string, options: {signal: AbortSignal}) => OutdoorPlace[] | Promise<OutdoorPlace[]>,
 *   onResults?: (result: JourneySearchResult<Context, IndoorEntry, OutdoorPlace>) => void,
 *   delayMs?: number,
 * }} options
 */
export function createJourneyPlaceSearch({ findIndoor, searchOutdoor, onResults, delayMs = 300 } = {}) {
  let version = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {AbortController | undefined} */
  let aborter;

  function cancel() {
    version++;
    clearTimeout(timer);
    timer = undefined;
    aborter?.abort();
    aborter = undefined;
  }

  /** @param {string} value @param {Context} context */
  function search(value, context = /** @type {Context} */ ({})) {
    cancel();
    const query = String(value || '').trim();
    const token = version;
    const indoor = findIndoor?.(query, context) || [];
    const shouldSearch = query.length >= 2 && typeof searchOutdoor === 'function';
    onResults?.({ query, context, indoor, outdoor: [], pending: shouldSearch, error: false });
    if (!shouldSearch) return;

    timer = setTimeout(async () => {
      timer = undefined;
      const controller = new AbortController();
      aborter = controller;
      try {
        const outdoor = await searchOutdoor(query, { signal: controller.signal });
        if (version === token && !controller.signal.aborted) {
          onResults?.({ query, context, indoor, outdoor: outdoor || [], pending: false, error: false });
        }
      } catch {
        if (version === token && !controller.signal.aborted) {
          onResults?.({ query, context, indoor, outdoor: [], pending: false, error: true });
        }
      }
    }, delayMs);
  }

  return Object.freeze({ search, cancel });
}
