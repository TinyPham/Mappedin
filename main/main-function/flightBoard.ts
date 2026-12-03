import { buildFlightWayfindingPlan, shouldRenderFlightNavigationActions } from "../../src/navigation/flightNavigationActions.js";
import { listTerminalDoors } from "../../src/navigation/terminalAccessDoors.js";
import { createFlightNavigationGuard } from "../../src/navigation/flightNavigationGuard.js";
import { buildFlightPassengerItinerary } from "../../src/navigation/flightPassengerItinerary.js";
import { isOutdoorJourneyNode } from "../../src/navigation/unifiedJourneyRouting.js";
import { selectNearestMappedDoor, selectShortestRoutableDoor, buildFlightTerminalRoutePlan, isCurrentCompleteFlightRoute, resolveFlightPrimaryCheckIn } from "../../src/navigation/flightTerminalRouting.js";
import { createArrivalAirOrigin, isArrivalAirOrigin } from '../../src/navigation/arrivalFlightJourney.js';
import { resolveArrivalTerminalAccess } from '../../src/navigation/arrivalTerminalAccess.js';
import { flightGateTargetIds } from '../../src/navigation/groundFloorGateRoles.js';
import arrivalBusGateConfig from '../../src/config/arrivalBusGates.json';
import { auditFlightControlZoneVisits } from "../../src/navigation/flightRouteAudit.js";
import { getEffectiveWayfindingOrigin } from "../../src/kiosk/kioskRuntime.js";
import { bindMobileFlightFilterAccordion } from "../../src/ui/mobileFlightFilterAccordion.mjs";

type FlightBoardContext = {
  readonly TranslationManager: typeof import('./index').TranslationManager;
  airportJourneyPreferences: any;
  readonly airportOperations: any;
  readonly airportRouteVersion: number;
  readonly allMapObjects: any[];
  arrivalFlightContext: any;
  readonly arrivalGateProjectionMarkers: ReturnType<typeof import('../../src/map/arrivalGateProjectionMarkerController.js').createArrivalGateProjectionMarkerController>;
  readonly clearNavigation: (preserveLocation?: boolean) => void;
  readonly drawNavigation: () => Promise<boolean | undefined>;
  readonly expandSidebar: (fromSearchBar?: boolean, disableFocus?: boolean, options?: { preserveCamera?: boolean; instant?: boolean; }) => void;
  readonly focusOnObject: (obj: any, zoomLevel: number, forceBearing?: number, forcePitch?: number) => Promise<void>;
  readonly getApiBaseUrl: () => string;
  readonly isMapInOverview: () => boolean;
  readonly kioskRuntime: Awaited<ReturnType<typeof import('../../src/kiosk/kioskRuntime.js').loadKioskRuntime>>;
  readonly latestAirportRoute: any;
  readonly mapData: any;
  readonly mapView: Awaited<ReturnType<typeof import('@mappedin/mappedin-js').show3dMap>>;
  readonly performFloorSwitch: (targetFloorId: string, reason: string) => Promise<void>;
  readonly setAreaInfoPanelVisible: (isVisible: boolean) => HTMLDivElement | null;
  readonly sidebarEl: HTMLElement | null;
  readonly updateHighlights: () => void;
  readonly updateInfo: any;
  readonly updateWayfindingUI: (preserveNodeInputs?: boolean) => void;
  wayfindingDestination: any;
  wayfindingDirections: any;
  wayfindingOrigin: any;
  wayfindingStopovers: any[];
};

export function initFlightInfoUI(context: FlightBoardContext) {
  const { TranslationManager, allMapObjects, arrivalGateProjectionMarkers, clearNavigation, drawNavigation, expandSidebar, focusOnObject, getApiBaseUrl, isMapInOverview, kioskRuntime, mapData, mapView, performFloorSwitch, setAreaInfoPanelVisible, sidebarEl, updateHighlights, updateInfo, updateWayfindingUI } = context;

    const modal = document.getElementById('flight-info-modal') as HTMLDivElement | null;
    const flightBtn = document.getElementById('btn-open-flight-info') as HTMLButtonElement | null;
    if (!modal || !flightBtn) {
      return;
    }

    // HELPER: Find object by Mappedin ID (Scoped to initFlightInfoUI but uses parent mapData)
    const findObjectByMappedinId = (id: string | null | undefined) => {
      if (!id || !allMapObjects) return null;
      return allMapObjects.find((obj: any) => obj.id === id || obj.mappedinId === id);
    };

    // HELPER: Build message when navigation is blocked by flight status
    const buildNavigationUnavailableMessage = (statusLabel: string) => {
      const template = TranslationManager.t('nav_blocked_by_status', 'Tính năng dẫn đường tạm khóa do trạng thái: {status}');
      return template.replace('{status}', statusLabel);
    };

    const closeBtn = modal.querySelector('#btn-close-flight-info') as HTMLButtonElement | null;
    const closeFooterBtn = modal.querySelector('#btn-close-flight-info-footer') as HTMLButtonElement | null;
    const filterToggle = modal.querySelector('#flight-filter-toggle') as HTMLButtonElement | null;
    const filterChevron = modal.querySelector('.flight-filter-chevron') as SVGElement | null;
    const modalBody = modal.querySelector('.flight-modal-body') as HTMLDivElement | null;
    const departureTab = modal.querySelector('#flight-tab-departure') as HTMLButtonElement | null;
    const arrivalTab = modal.querySelector('#flight-tab-arrival') as HTMLButtonElement | null;
    const dateInput = modal.querySelector('#flight-date-input') as HTMLInputElement | null;
    const dateText = modal.querySelector('#flight-date-text') as HTMLSpanElement | null;
    const dateDisplay = modal.querySelector('#flight-date-display') as HTMLButtonElement | null;
    const searchInput = modal.querySelector('#flight-search-input') as HTMLInputElement | null;
    const statusFilter = modal.querySelector('#flight-status-filter') as HTMLSelectElement | null;
    const summary = modal.querySelector('#flight-list-summary') as HTMLDivElement | null;
    const loading = modal.querySelector('#flight-list-loading') as HTMLDivElement | null;
    const empty = modal.querySelector('#flight-list-empty') as HTMLDivElement | null;
    const error = modal.querySelector('#flight-list-error') as HTMLDivElement | null;
    const container = modal.querySelector('#flight-list-container') as HTMLDivElement | null;

    if (!closeBtn || !closeFooterBtn || !filterToggle || !filterChevron || !modalBody || !departureTab || !arrivalTab || !dateInput || !dateText || !dateDisplay || !searchInput || !statusFilter || !summary || !loading || !empty || !error || !container) {
      return;
    }

    type FlightRecord = {
      FlightId: number;
      FlightNo: string;
      FlightDate: string;
      ArrDep: 'A' | 'D';
      Route?: string | null;
      Airline?: string | null;
      Status?: string | null;
      Source?: string | null;
      RawStatus?: string | null;
      FIDS_Remark?: string | null;
      PassengerStatusText?: string | null;
      PassengerStatusTextEn?: string | null;
      ScheduledTime?: string | null;
      EstimatedTime?: string | null;
      ActualTime?: string | null;
      Gate?: number | null;
      CheckInIsland?: string | null;
      CheckInCounterSpec?: string | null;
      Belt?: number | null;
      TrafficClass?: 'domestic' | 'international' | null;
      CkiRow?: string | null;
      DGATE?: number | null;
      AGATE?: number | null;
      APRK?: string | null;
      EXIT?: string | null;
      Lobby?: string | null;
      Gate_MappedinID?: string | null;
      Belt_MappedinID?: string | null;
      PrimaryCheckIn_MappedinID?: string | null;
      HasCheckInMapping?: boolean;
      HasGateNavigation?: boolean;
      HasBeltNavigation?: boolean;
    };

    type FlightNavigationCounter = {
      FlightId: number;
      CheckInIsland: string;
      CounterNo: number;
      CheckIn_MappedinID?: string | null;
    };

    type FlightNavigationPayload = {
      flight: (FlightRecord & {
        Gate_MappedinID?: string | null;
        Belt_MappedinID?: string | null;
        HasGateNavigation?: boolean;
        HasBeltNavigation?: boolean;
        HasCheckInMapping?: boolean;
      }) | null;
      counters: FlightNavigationCounter[];
    };

    const formatLocalDateInputValue = (date: Date) => {
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };

    const getFlightDateRange = () => {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const minDate = new Date(today);
      minDate.setDate(today.getDate() - 3);

      return {
        minDate,
        maxDate: today,
        minValue: formatLocalDateInputValue(minDate),
        maxValue: formatLocalDateInputValue(today)
      };
    };

    const clampFlightDateToAllowedRange = (value: string) => {
      const range = getFlightDateRange();
      if (!value) return range.maxValue;
      if (value < range.minValue) return range.minValue;
      if (value > range.maxValue) return range.maxValue;
      return value;
    };

    const applyFlightDateBounds = () => {
      const range = getFlightDateRange();
      dateInput.min = range.minValue;
      dateInput.max = range.maxValue;
      state.date = clampFlightDateToAllowedRange(state.date);
      dateInput.value = state.date;
      return range;
    };

    const state = {
      mode: 'D' as 'A' | 'D',
      date: clampFlightDateToAllowedRange(dateInput.value),
      search: '',
      status: 'ALL',
      flights: [] as FlightRecord[]
    };
    applyFlightDateBounds();

    let currentCalendarDate = new Date(state.date);

    const generateCalendarDays = (year: number, month: number) => {
      const firstDay = new Date(year, month, 1).getDay();
      const lastDate = new Date(year, month + 1, 0).getDate();

      const range = getFlightDateRange();
      const todayStr = range.maxValue;
      const selectedStr = state.date;

      let html = '';
      // Empty slots before first day of month
      for (let i = 0; i < firstDay; i++) {
        html += '<div class="calendar-day empty"></div>';
      }
      // Actual days
      for (let d = 1; d <= lastDate; d++) {
        const fullDate = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

        const currentDate = new Date(year, month, d);
        const isValidDate = currentDate >= range.minDate && currentDate <= range.maxDate;

        const classes = ['calendar-day'];
        if (!isValidDate) classes.push('disabled');
        if (fullDate === todayStr) classes.push('today');
        if (fullDate === selectedStr && isValidDate) classes.push('active');

        if (isValidDate) {
          html += `<div class="${classes.join(' ')}" data-date="${fullDate}">${d}</div>`;
        } else {
          // Disable clicking by omitting data-date and apply inline styling for visual lock
          html += `<div class="${classes.join(' ')}" style="opacity: 0.3; cursor: not-allowed;">${d}</div>`;
        }
      }
      return html;
    };

    const renderCalendar = () => {
      let calendarDropdown = modal.querySelector('.calendar-dropdown') as HTMLDivElement | null;
      if (!calendarDropdown) {
        calendarDropdown = document.createElement('div');
        calendarDropdown.className = 'calendar-dropdown hidden';
        dateDisplay.parentElement?.appendChild(calendarDropdown);
      }

      const year = currentCalendarDate.getFullYear();
      const month = currentCalendarDate.getMonth();
      const monthLabel = TranslationManager.t(`month_${month + 1}`, String(month + 1));

      calendarDropdown.innerHTML = `
        <div class="calendar-header">
          <button class="calendar-nav-btn prev" type="button">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6"></polyline></svg>
          </button>
          <div class="calendar-title">${monthLabel} ${year}</div>
          <button class="calendar-nav-btn next" type="button">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"></polyline></svg>
          </button>
        </div>
        <div class="calendar-grid">
          ${[0, 1, 2, 3, 4, 5, 6].map(d => `<div class="calendar-day-label">${TranslationManager.t(`day_${d}`)}</div>`).join('')}
          ${generateCalendarDays(year, month)}
        </div>
        <div class="calendar-footer">
          <button class="calendar-today-btn" type="button">${TranslationManager.t('today_label', 'Hôm nay')}</button>
        </div>
      `;

      // Calendar Navigation
      calendarDropdown.querySelector('.prev')?.addEventListener('click', (e) => {
        e.stopPropagation();
        currentCalendarDate.setMonth(currentCalendarDate.getMonth() - 1);
        renderCalendar();
      });
      calendarDropdown.querySelector('.next')?.addEventListener('click', (e) => {
        e.stopPropagation();
        currentCalendarDate.setMonth(currentCalendarDate.getMonth() + 1);
        renderCalendar();
      });

      // Today Selection
      calendarDropdown.querySelector('.calendar-today-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        state.date = getFlightDateRange().maxValue;
        updateDateText();
        calendarDropdown?.classList.add('hidden');
        void loadFlights();
      });

      // Day Selection
      calendarDropdown.querySelectorAll('.calendar-day:not(.empty)').forEach(el => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const dayStr = (el as HTMLElement).getAttribute('data-date');
          if (dayStr) {
            state.date = clampFlightDateToAllowedRange(dayStr);
            updateDateText();
            calendarDropdown?.classList.add('hidden');
            void loadFlights();
          }
        });
      });
    };

    const flightApiBaseUrl = getApiBaseUrl();

    const formatTimeValue = (value?: string | null) => {
      if (!value) return '-';
      const text = String(value);
      return text.length >= 16 && text[10] === 'T' ? text.slice(11, 16) : text.slice(0, 5);
    };

    const updateDateText = () => {
      applyFlightDateBounds();
      dateInput.value = state.date;
      const parts = state.date.split('-');
      if (parts.length === 3) {
        // We stick to DD/MM/YYYY as requested but ensure it's updated
        dateText.textContent = `${parts[2]}/${parts[1]}/${parts[0]}`;
      } else {
        dateText.textContent = state.date;
      }
    };

    const updateTabState = () => {
      departureTab.classList.toggle('active', state.mode === 'D');
      arrivalTab.classList.toggle('active', state.mode === 'A');
    };

    const renderStatusOptions = () => {
      const options = new Map<string, string>();
      options.set('ALL', TranslationManager.t('flight_status_all', 'Tất cả trạng thái'));
      state.flights.filter(flight => flight.ArrDep === state.mode).forEach(flight => {
        const meta = canonicalizeStatusUi(flight);
        // Raw identity, not the compatibility enum or translated label, owns
        // ACIS filter selection. Display only the dictionary label and omit
        // missing-label placeholders from the dropdown.
        if (meta.fidsKey && meta.label === '-') return;
        options.set(meta.fidsKey ?? meta.key, meta.label);
      });
      const optionData = Array.from(options);
      const selectedValue = optionData.some(([value]) => value === state.status) ? state.status : 'ALL';
      statusFilter.innerHTML = '';
      optionData.forEach(([value, label]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        option.selected = value === selectedValue;
        statusFilter.appendChild(option);
      });
      state.status = selectedValue;
    };

    const updateSummary = (count: number) => {
      const label = TranslationManager.t('flights_found', 'chuyến bay');
      summary.textContent = state.mode === 'D'
        ? `${TranslationManager.t('flight_departure', 'Chuyến bay đi')} (${count} ${label})`
        : `${TranslationManager.t('flight_arrival', 'Chuyến bay đến')} (${count} ${label})`;
    };

    const canonicalizeStatusStrict = (flight: FlightRecord) => {
      const raw = String(flight.Status || '').trim().toUpperCase();
      if (flight.ArrDep === 'D') {
        if (raw === 'CHECKIN_OPEN') return { key: raw, label: TranslationManager.t(raw, 'Đang làm thủ tục'), tone: 'positive', canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping), navigationBlockedByStatus: false };
        if (raw === 'BOARDING') return { key: raw, label: TranslationManager.t(raw, 'Đang lên máy bay'), tone: 'warning', canNavigateGate: false, canNavigateCheckin: false, navigationBlockedByStatus: true };
        if (raw === 'DELAYED') return { key: raw, label: TranslationManager.t(raw, 'Chậm / trễ'), tone: 'warning', canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping), navigationBlockedByStatus: false };
        if (raw === 'CLOSED') return { key: raw, label: TranslationManager.t(raw, 'Đóng quầy'), tone: 'warning', canNavigateGate: false, canNavigateCheckin: false, navigationBlockedByStatus: true };
        if (raw === 'DEPARTED') return { key: raw, label: TranslationManager.t(raw, 'Đã cất cánh'), tone: 'danger', canNavigateGate: false, canNavigateCheckin: false, navigationBlockedByStatus: true };
        if (raw === 'CANCELLED') return { key: raw, label: TranslationManager.t(raw, 'Hủy chuyến'), tone: 'danger', canNavigateGate: false, canNavigateCheckin: false, navigationBlockedByStatus: true };
        if (raw === 'LAST_CALL') return { key: 'LAST_CALL', label: TranslationManager.t('LAST_CALL', 'Hành khách cuối lên tàu bay đi'), tone: 'warning', canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping), navigationBlockedByStatus: false };
        if (raw === 'SCHEDULED') return { key: raw, label: TranslationManager.t('flight_status_scheduled', 'Theo kế hoạch'), tone: 'positive', canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping), navigationBlockedByStatus: false };
        // Fallback to key if no match
        return { key: raw, label: TranslationManager.t(raw, raw), tone: 'warning', canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping), navigationBlockedByStatus: false };
      }
      if (raw === 'SCHEDULED') return { key: raw, label: TranslationManager.t('flight_status_scheduled', 'Theo kế hoạch'), tone: 'positive', canNavigateBelt: Boolean(flight.Belt_MappedinID), navigationBlockedByStatus: false };
      if (raw === 'CANCELLED') return { key: raw, label: TranslationManager.t(raw, 'Hủy chuyến'), tone: 'danger', canNavigateBelt: false, navigationBlockedByStatus: true };
      if (raw === 'DELAYED') return { key: raw, label: TranslationManager.t(raw, 'Chậm chuyến'), tone: 'warning', canNavigateBelt: false, navigationBlockedByStatus: true };

      if (raw === 'LANDED') return { key: raw, label: TranslationManager.t(raw, 'Đã hạ cánh'), tone: 'positive', canNavigateBelt: Boolean(flight.Belt_MappedinID), navigationBlockedByStatus: false };
      if (raw === 'BAGGAGE_LOADING') return { key: raw, label: TranslationManager.t(raw, 'Đang trả hành lý'), tone: 'positive', canNavigateBelt: Boolean(flight.Belt_MappedinID), navigationBlockedByStatus: false };
      if (raw === 'BAGGAGE_DONE') return { key: raw, label: TranslationManager.t(raw, 'Trả xong hành lý'), tone: 'danger', canNavigateBelt: false, navigationBlockedByStatus: true };

      // Fallback to key if no match
      return { key: raw, label: TranslationManager.t(raw, raw), tone: 'warning', canNavigateBelt: Boolean(flight.Belt_MappedinID), navigationBlockedByStatus: false };
    };

    const getFidsStatusPresentation = (flight: FlightRecord) => {
      const dictionaryText = (value?: string | null) => typeof value === 'string' ? value.trim() || null : null;
      const code = dictionaryText(flight.FIDS_Remark) ?? dictionaryText(flight.RawStatus);
      const vi = dictionaryText(flight.PassengerStatusText);
      const en = dictionaryText(flight.PassengerStatusTextEn);
      return {
        // Include both source texts so label variants never collapse, and keep
        // selection stable when switching languages. Missing FIDS is only a UI
        // placeholder; SCH/Status must never supply an invented FIDS label.
        fidsKey: `FIDS:${JSON.stringify([flight.ArrDep, code, vi, en])}`,
        fidsCode: code,
        label: (TranslationManager.currentLang === 'en' ? en : vi) ?? '-'
      };
    };

    const escapeFlightStatusHtml = (value: string) => value.replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]!));

    const canonicalizeStatusUi = (flight: FlightRecord) => {
      // Keep key/tone/navigation policy from the compatibility enum untouched.
      const meta = {
        ...canonicalizeStatusStrict(flight),
        ...(flight.Source === 'ACISPLTH' ? getFidsStatusPresentation(flight) : {})
      } as any;
      if (flight.ArrDep === 'D' && !meta.navigationBlockedByStatus) {
        return { ...meta, canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateCheckin: Boolean(flight.HasCheckInMapping) };
      }
      if (flight.ArrDep === 'A' && !meta.navigationBlockedByStatus) {
        return { ...meta, canNavigateGate: Boolean(flight.Gate_MappedinID), canNavigateBelt: Boolean(flight.Belt_MappedinID) };
      }
      return meta;
    };

    const getNavigationDataIssues = (flight: FlightRecord) => {
      const issues: string[] = [];
      if (flight.ArrDep === 'D') {
        if (!(flight.DGATE ?? flight.Gate)) issues.push(TranslationManager.t('issue_missing_gate', 'Chuyến bay chưa có dữ liệu gate.'));
        else if (!flight.Gate_MappedinID && !flight.HasGateNavigation) issues.push(TranslationManager.t('issue_no_gate_mapping', 'Chưa cấu hình mapping gate cho chuyến bay này.'));

        if (!flight.CheckInIsland || !flight.CheckInCounterSpec) issues.push(TranslationManager.t('issue_missing_checkin', 'Chuyến bay chưa có dữ liệu check-in.'));
        else if (!flight.HasCheckInMapping) issues.push(TranslationManager.t('issue_no_checkin_mapping', 'Chưa cấu hình mapping check-in cho chuyến bay này.'));
      } else {
        if (!flight.AGATE && !flight.Gate) issues.push('Chuyến bay chưa có gate đến.');
        else if (!flight.Gate_MappedinID) issues.push('Chưa cấu hình mapping gate đến cho chuyến bay này.');
        if (!flight.Belt) issues.push(TranslationManager.t('issue_missing_belt', 'Chuyến bay chưa có dữ liệu băng chuyền.'));
        else if (!flight.Belt_MappedinID && !flight.HasBeltNavigation) issues.push(TranslationManager.t('issue_no_belt_mapping', 'Chưa cấu hình mapping băng chuyền cho chuyến bay này.'));
      }
      return issues;
    };

    const resolveGateObjectStrict = (flight: FlightRecord) => flightGateTargetIds({
      flight,gates:context.airportOperations.gates,busAreas:arrivalBusGateConfig.areas
    }).map(findObjectByMappedinId).find(Boolean) || null;
    const resolveBeltObjectStrict = (flight: FlightRecord) => findObjectByMappedinId(flight.Belt_MappedinID);
    const resolveAssignedCheckIn = (flight: FlightRecord, counters: FlightNavigationCounter[] = []) =>
      resolveFlightPrimaryCheckIn({flight,counters,resolveObject:findObjectByMappedinId});

    const switchToDirectionsTab = () => {
      const tabDirections = document.getElementById('tab-directions') as HTMLElement | null;
      tabDirections?.click();
    };

    const openInfoForObject = async (obj: any, zoomLevel: number = 20) => {
      if (!obj) return;

      // Space có .floor.id, Location có .floorId
      const targetFloorId = obj.floorId || (obj.floor && obj.floor.id) || (obj.coordinate && obj.coordinate.floorId);
      if (targetFloorId) {
        const isCurrentlyOverview = isMapInOverview();
        if (isCurrentlyOverview || (mapView.currentFloor && mapView.currentFloor.id !== targetFloorId)) {
          console.log(`✈️ Switching floor for Flight Object: ${targetFloorId} (From Overview: ${isCurrentlyOverview})`);
          await performFloorSwitch(targetFloorId, "Flight UI Interaction");
          // Small delay to ensure SDK state is stable before camera focus
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      focusOnObject(obj, zoomLevel);
      if (typeof updateInfo === 'function') updateInfo(obj);
    };

    // Physical SDK routes here are for demo only: procedural checkpoints and
    // passenger clearance remain unverified, even when Mappedin finds a path.
    const flightNavigationGuard=createFlightNavigationGuard(()=>context.airportRouteVersion);
    const createFlightJourneyPreview = (flight: FlightRecord) => {
      const details = document.createElement('details');
      details.className = 'flight-journey-preview';
      const summary = document.createElement('summary');
      summary.textContent = 'Xem chi tiết hành trình';
      details.append(summary);

      const selectors = document.createElement('div');
      selectors.className = 'flight-journey-choices';
      const selectDoor = (labelText: string, kind: string, defaultCode: string, optional = false) => {
        const label = document.createElement('label');
        label.textContent = labelText;
        const select = document.createElement('select');
        if (optional) select.add(new Option('Chỉ đến sảnh công cộng', ''));
        for (const door of listTerminalDoors(kind)) select.add(new Option(`${door.code} · ${door.floorCode}`, door.code));
        select.value = defaultCode;
        label.append(select);
        selectors.append(label);
        return select;
      };
      const checkinTarget = flight.ArrDep === 'D'
        ? resolveAssignedCheckIn(flight)
        : null;
      const nearestEntrance = flight.ArrDep === 'D' ? selectNearestMappedDoor({
        target:checkinTarget,resolveObject:findObjectByMappedinId
      }) : null;
      const entrance = flight.ArrDep === 'D' ? selectDoor('Cửa vào nhà ga · ưu tiên gần check-in', 'terminal-access', nearestEntrance?.door.code || 'D1') : null;
      let entranceHint: HTMLParagraphElement | null = null;
      if (entrance) {
        const hint = document.createElement('p');
        hint.className = 'flight-journey-door-hint';
        hint.textContent = nearestEntrance
          ? `Đang kiểm tra đường đi bộ từ các cửa 3F; tạm đề xuất ${nearestEntrance.door.code} theo tọa độ.`
          : 'Đang kiểm tra đường đi bộ từ các cửa 3F; tạm chọn D1 nếu chưa tìm được tuyến.';
        selectors.append(hint);
        entranceHint=hint;
      }
      const exit = flight.ArrDep === 'A' ? selectDoor('Cửa ra sảnh công cộng', 'arrival-public-exit', 'EXIT A') : null;
      const exitHint = flight.ArrDep === 'A' ? document.createElement('p') : null;
      if(exitHint) {
        exitHint.className='flight-journey-door-hint';
        exitHint.textContent='Đang kiểm tra EXIT có thể đi tới từ băng chuyền trên map.';
        selectors.append(exitHint);
      }
      let arrivalAccess: HTMLSelectElement | null = null;
      if (flight.ArrDep === 'A') {
        const label = document.createElement('label');
        label.textContent = 'Phương thức từ tàu bay vào nhà ga (mô phỏng)';
        arrivalAccess = document.createElement('select');
        arrivalAccess.add(new Option('Tự động theo tầng gate đã gán (tham chiếu)', 'unspecified'));
        arrivalAccess.add(new Option('Cầu ống lồng · vào tầng 1F', 'airbridge'));
        arrivalAccess.add(new Option('Đỗ xa · xe bus vào tầng trệt GF', 'remote-bus'));
        label.append(arrivalAccess);
        selectors.append(label);
      }
      let ground: HTMLSelectElement | null = null;
      if (flight.ArrDep === 'A') {
        const label = document.createElement('label');
        label.textContent = 'Sau sảnh công cộng';
        ground = document.createElement('select');
        ground.add(new Option('Dừng tại sảnh công cộng', ''));
        const optgroupParking = document.createElement('optgroup');
        optgroupParking.label = 'Đi nhà để xe · tầng 1F';
        listTerminalDoors('parking-connection').forEach(door => optgroupParking.append(new Option(`${door.code} · ${door.floorCode}`, door.code)));
        const optgroupPickup = document.createElement('optgroup');
        optgroupPickup.label = 'Xuống tầng trệt đón xe · GF';
        listTerminalDoors('terminal-access').filter(door => door.floorCode === 'GF')
          .forEach(door => optgroupPickup.append(new Option(`${door.code} · ${door.floorCode}`, door.code)));
        ground.append(optgroupParking, optgroupPickup);
        label.append(ground);
        selectors.append(label);
      }
      details.append(selectors);

      if (flight.ArrDep === 'A') {
        const aerial = document.createElement('div');
        aerial.className = 'flight-journey-airpath';
        const subtitle = document.createElement('span');
        subtitle.textContent = `Đường bay minh họa: ${flight.Route || 'sân bay khởi hành'} → Long Thành → AGATE ${flight.AGATE ?? flight.Gate ?? 'chưa phân'}`;
        aerial.innerHTML = '<svg viewBox="0 0 320 90" role="img" aria-label="Mô phỏng đường bay cong từ sân bay xuất phát và hạ xuống AGATE"><path d="M18 69 C90 -2 205 -2 291 44 L291 76" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="6 5"/><circle cx="18" cy="69" r="5" fill="currentColor"/><path d="M286 68 L291 78 L296 68" fill="none" stroke="currentColor" stroke-width="2.5"/><circle cx="291" cy="80" r="4" fill="currentColor"/></svg>';
        aerial.append(subtitle);
        details.append(aerial);
      }

      const stages = document.createElement('ol');
      stages.className = 'flight-journey-stages';
      details.append(stages);
      const advisories = document.createElement('div');
      advisories.className = 'flight-journey-advisories';
      details.append(advisories);

      const renderStages = () => {
        stages.replaceChildren();
        advisories.replaceChildren();
        try {
          const itinerary = buildFlightPassengerItinerary({
            flight, entranceCode: entrance?.value, exitCode: exit?.value,
            groundAccessCode: ground?.value || null,
            arrivalAccessMode: arrivalAccess?.value || 'unspecified', config:context.airportOperations
          });
          for (const stage of itinerary.steps) {
            const item = document.createElement('li');
            const title = document.createElement('span');
            title.textContent = `${stage.label}${stage.floorCode ? ` · ${stage.floorCode}` : ''}${stage.control ? ' · Điểm kiểm soát' : ''}${stage.isDepartureMappedObject ? ' · Vị trí gate đi tham chiếu; chưa xác minh cửa vào nhà ga của khách đến' : ''}`;
            item.append(title);
            if (stage.mappedinId) {
              const focus = document.createElement('button');
              focus.type = 'button';
              focus.className = 'flight-journey-focus';
              focus.textContent = 'Xem vị trí';
              focus.addEventListener('click', async () => {
                const object = findObjectByMappedinId(stage.mappedinId);
                if (!object) { showFlightMessage(`Không tìm thấy vị trí ${stage.label} trong phiên bản bản đồ đang tải.`); return; }
                try { await openInfoForObject(object); closeModal(); } catch (e: any) { showFlightMessage(e?.message || 'Không thể hiển thị vị trí.'); }
              });
              item.append(focus);
            }
            stages.append(item);
          }
          if (itinerary.advisories.length) {
            const label = document.createElement('strong');
            label.textContent = 'Tình huống cần lưu ý (chỉ hướng dẫn nghiệp vụ)';
            const notes = document.createElement('ul');
            for (const note of itinerary.advisories) {
              const item = document.createElement('li');
              item.textContent = note;
              notes.append(item);
            }
            advisories.append(label, notes);
          }
        } catch (e: any) {
          const item = document.createElement('li');
          item.textContent = e?.message === 'UNKNOWN_TRAFFIC'
            ? 'Chưa xác định chuyến nội địa hay quốc tế để hiển thị đúng quy trình.'
            : 'Thiếu dữ liệu để dựng hành trình mô phỏng.';
          stages.append(item);
        }
      };
      const invalidateFlightPreviewRoute=()=>{
        flightNavigationGuard.invalidate();
        if(String(context.latestAirportRoute?.context?.flightContext?.FlightId??'')===String(flight.FlightId) ||
          String(context.arrivalFlightContext?.flight?.FlightId??'')===String(flight.FlightId)) {
          clearNavigation();
        }
      };
      entrance?.addEventListener('change', () => { invalidateFlightPreviewRoute();entrance.dataset.userSelected='true';renderStages(); });
      exit?.addEventListener('change', () => { invalidateFlightPreviewRoute();exit.dataset.userSelected='true';renderStages(); });
      arrivalAccess?.addEventListener('change', () => { invalidateFlightPreviewRoute();renderStages(); });
      ground?.addEventListener('change', () => { invalidateFlightPreviewRoute();renderStages(); });
      const refreshRecommendedDoor = async (allowClosed = false, departureCheckin = checkinTarget) => {
        try {
          if (entrance && departureCheckin) {
            const nearestWalkable = await selectShortestRoutableDoor({
              target:departureCheckin,
              doors:listTerminalDoors('terminal-access').filter(door=>door.floorCode==='3F'),
              resolveObject:findObjectByMappedinId,
              getDirections:(from:any,to:any,options:any)=>mapData.getDirections(from,to,options)
            });
            if ((!details.open&&!allowClosed) || entrance.dataset.userSelected==='true') return;
            if (nearestWalkable) {
              entrance.value=nearestWalkable.door.code;
              if (entranceHint) entranceHint.textContent=`Đề xuất ${nearestWalkable.door.code} theo tuyến đi bộ Mappedin (${Math.round(nearestWalkable.distanceMeters)} m tới check-in); có thể đổi cửa.`;
            } else if(entranceHint) entranceHint.textContent='Chưa có đường đi bộ xác nhận từ cửa 3F tới check-in; cửa hiển thị chỉ là lựa chọn tạm.';
          }
          if (exit) {
            const beltTarget=findObjectByMappedinId(flight.Belt_MappedinID);
            const nearestWalkable=await selectShortestRoutableDoor({
              target:beltTarget,doors:listTerminalDoors('arrival-public-exit'),
              resolveObject:findObjectByMappedinId,candidateToTarget:false,
              getDirections:(from:any,to:any,options:any)=>mapData.getDirections(from,to,options)
            });
            if ((!details.open&&!allowClosed) || exit.dataset.userSelected==='true') return;
            if(nearestWalkable) {
              exit.value=nearestWalkable.door.code;
              if(exitHint) exitHint.textContent=`Đề xuất ${nearestWalkable.door.code}: ${Math.round(nearestWalkable.distanceMeters)} m đi bộ từ băng chuyền theo Mappedin; có thể đổi cửa.`;
            } else if(exitHint) exitHint.textContent='Chưa tìm thấy EXIT nối tới băng chuyền trên graph; vui lòng kiểm tra trước khi dẫn đường.';
          }
          if(details.open) renderStages();
        } catch (error) { console.warn('[Flight journey] Door recommendation unavailable:',error); }
      };
      details.addEventListener('toggle', () => {
        if(details.open) {renderStages();void refreshRecommendedDoor();}
      });

      const prepareDepartureRoute = async (payload: FlightNavigationPayload) => {
        const request = flightNavigationGuard.begin();
        const mappedFlight = {...flight, ...payload.flight};
        const checkin = resolveAssignedCheckIn(mappedFlight, payload.counters || []);
        const gate = resolveGateObjectStrict(mappedFlight);
        if (!checkin || !gate) throw new Error('Thiếu gate hoặc check-in để tạo đường đi');
        await refreshRecommendedDoor(true, checkin);
        flightNavigationGuard.assertCurrent(request);
        const hallEntrance = findObjectByMappedinId(listTerminalDoors('terminal-access')
          .find(door => door.code === entrance?.value)?.mappedinId);
        if (!hallEntrance) throw new Error('Chưa tìm thấy cửa sảnh gần quầy thủ tục trên bản đồ.');
        return routeBetweenObjects(checkin, gate, mappedFlight, hallEntrance);
      };
      const drawFlightIndoorJourney = async () => {
        arrivalGateProjectionMarkers.clear();
        const routeRequest=flightNavigationGuard.begin();
        context.arrivalFlightContext = null;
        const checkCurrent=(expectedVersion=routeRequest.mapVersion)=>
          flightNavigationGuard.assertCurrent(routeRequest,expectedVersion);
        try {
          const payload = await fetchNavigationTargets(flight.FlightId);
          checkCurrent();
          if (!payload.flight) throw new Error('Không tìm thấy chuyến bay trong dữ liệu demo.');
          const mappedFlight = {...flight, ...payload.flight};
          const assignedGateObject = resolveGateObjectStrict(mappedFlight);
          let gateObject=assignedGateObject;
          const beltObject=flight.ArrDep==='A'?resolveBeltObjectStrict(mappedFlight):null;
          // Validate all air metadata before changing fields or drawing/closing
          // the native flight route. A bad catalog entry remains actionable here.
          const arrivalAir = flight.ArrDep==='A' ? await (async()=>{
            const origin=createArrivalAirOrigin(mappedFlight);
            const flightPath=await fetchFlightPath(mappedFlight.FlightId);
            checkCurrent();
            return {origin,flightPath};
          })() : null;
          if(flight.ArrDep==='A')arrivalGateProjectionMarkers.showForArrival({
            flight:mappedFlight,gate:assignedGateObject,accessMode:arrivalAccess?.value||'unspecified'
          });
          // The route action also needs a reachable default when the itinerary
          // has never been expanded. Explicit user selections remain untouched.
          await refreshRecommendedDoor(true);
          checkCurrent();
          // Freeze the resolved choice before computing legs; older background
          // recommendations cannot rewrite this request's selected doors.
          if(entrance)entrance.dataset.userSelected='true';
          if(exit)exit.dataset.userSelected='true';
          let arrivalOrigin=gateObject;
          let approximateArrivalAccess: any=null;
          if(flight.ArrDep==='A' && gateObject && beltObject) {
            const access=await resolveArrivalTerminalAccess({flight:mappedFlight,gate:assignedGateObject,belt:beltObject,
              mode:arrivalAccess?.value||'unspecified',busAreas:arrivalBusGateConfig.areas,
              resolveObject:findObjectByMappedinId,doors:mapData.getByType('door'),
              mobility:context.airportJourneyPreferences.mobility,
              createCoordinate:(point:any)=>mapView.createCoordinate(point),
              getDirections:(from:any,to:any,options:any)=>mapData.getDirections(from,to,options)});
            checkCurrent();
            gateObject=access.entry;
            arrivalOrigin=access.accessOrigin;
            approximateArrivalAccess=access.approximate?access:null;
            if(arrivalAir)Object.assign(arrivalAir,{access,assignedGate:assignedGateObject});
          }
          const plan = flight.ArrDep === 'D' ? buildFlightTerminalRoutePlan({
            direction:'departure',
            entrance:findObjectByMappedinId(listTerminalDoors('terminal-access').find(d=>d.code===entrance?.value)?.mappedinId),
            checkin:resolveAssignedCheckIn(mappedFlight,payload.counters || []),
            gate:gateObject
          }) : buildFlightTerminalRoutePlan({
            direction:'arrival',gate:arrivalOrigin,belt:beltObject,
            exit:findObjectByMappedinId(listTerminalDoors('arrival-public-exit').find(d=>d.code===exit?.value)?.mappedinId),
            ground:ground?.value ? findObjectByMappedinId(listTerminalDoors().find(d=>d.code===ground.value)?.mappedinId) : null
          });
          context.wayfindingOrigin = plan.origin;
          context.wayfindingDestination = plan.destination;
          context.wayfindingStopovers = plan.stopovers;
          context.airportJourneyPreferences = {
            ...context.airportJourneyPreferences, requireProcedure:false,
            journeyKind:flight.ArrDep==='A'?'arrival':'departure',
            trafficClass:flight.TrafficClass,flightContext:mappedFlight
          };
          updateWayfindingUI();
          updateHighlights();
          switchToDirectionsTab();
          const versionBeforeDraw=context.airportRouteVersion;
          await drawNavigation();
          checkCurrent(versionBeforeDraw+1);
          const actualLegs=context.latestAirportRoute?.legs;
          if (!context.wayfindingDirections || !isCurrentCompleteFlightRoute({route:context.latestAirportRoute,plan,flightId:mappedFlight.FlightId})) {
            throw new Error('Map chưa tính đủ tuyến của chuyến bay và các cửa đã chọn. Hãy thử cửa khác hoặc kiểm tra mạng đường đi.');
          }
          const audit=auditFlightControlZoneVisits({
            direction:flight.ArrDep==='D'?'departure':'arrival',trafficClass:flight.TrafficClass,
            legs:actualLegs,zones:context.airportOperations.zones||[]
          });
          const routeNotice=document.createElement('p');
          routeNotice.className='flight-journey-notice';
          const roleLabels:Record<string,string>={
            'domestic-security':'ANHK quốc nội','international-security':'ANHK quốc tế',
            emigration:'xuất cảnh',immigration:'nhập cảnh','arrival-customs':'Hải quan'
          };
          const crossed=audit.observedRoles.map((role:string)=>roleLabels[role]||role).join(' → ')||'chưa có vùng kiểm soát nào được ghi nhận';
          const missing=audit.missingRoles.map((role:string)=>roleLabels[role]||role).join(', ');
          routeNotice.textContent=`Tuyến Mappedin demo: ${actualLegs.length} đoạn; giao vùng kiểm soát theo hình học: ${crossed}. ${missing?`Chưa thấy vùng: ${missing}.`:''} ${!audit.inExpectedOrder?'Thứ tự vùng cần kiểm tra lại. ':''}`+
            (approximateArrivalAccess?approximateArrivalAccess.mode==='remote-bus'
              ?' Lối tiếp cận từ gate xe bus tầng trệt lên hành lang đến còn phần chưa xác minh. Chỉ dẫn đi bộ bắt đầu tại điểm SDK khả dụng.'
              :approximateArrivalAccess.entry?.arrivalGateProjection?.method==='user-confirmed-arrival-entry'
                ?' Lối vào tầng 1 dùng điểm gate đến đã được đối chiếu. Vị trí cầu ống lồng thực tế vẫn cần xác minh.'
                :' Điểm gate đến ở tầng 1 giữ nguyên kinh độ/vĩ độ của gate đã gán. Vị trí cầu ống lồng thực tế chưa được xác minh.':'')+
            ' Giao vùng trên hình học chưa xác nhận chiều đi, lối kiểm soát hoặc quyền đi qua.';
          document.getElementById('instructions-list')?.prepend(routeNotice);
          const completedFlightRoute=context.latestAirportRoute;
          const completedFlightRouteVersion=context.airportRouteVersion;
          if(!flightNavigationGuard.isSequenceCurrent(routeRequest) || context.latestAirportRoute!==completedFlightRoute || context.airportRouteVersion!==completedFlightRouteVersion) return null;
          // Keep the route instruction list visible after choosing a flight.
          // drawNavigation() already closes the location info panel; reopening
          // it here would push the step-by-step cards below the sidebar viewport.
          setAreaInfoPanelVisible(false);
          completedFlightRoute.flightJourneyPreview={
            approximateArrivalAccess:Boolean(approximateArrivalAccess),
            handoffCode:flight.ArrDep==='D'?entrance?.value:ground?.value||exit?.value,
            ...(arrivalAir?{arrival:{...arrivalAir,flight:mappedFlight,gate:gateObject,accessOrigin:arrivalOrigin}}:{}),
          };
          closeModal();
          return completedFlightRoute;
        } catch (e:any) {
          if(e?.message==='ROUTE_SUPERSEDED' || !flightNavigationGuard.isSequenceCurrent(routeRequest)) return null;
          showFlightMessage(e?.message === 'MISSING_ROUTE_POINTS'
            ? 'Thiếu vị trí Mappedin của cửa, AGATE, check-in, băng chuyền hoặc EXIT để tính tuyến.'
            : e?.message==='ARRIVAL_BUS_ENTRY_MISSING'?'Chưa tìm thấy gate đến xe bus đúng luồng quốc nội/quốc tế trên bản đồ.'
            : e?.message==='ARRIVAL_GROUND_GATE_REQUIRES_BUS'?'Gate tầng trệt không dùng làm cửa cầu ống lồng. Chọn Gate đến xe buýt cho luồng đến.'
            : e?.message==='ARRIVAL_BUS_GRAPH_UNAVAILABLE'?'Gate đến xe bus chưa nối được tới hành lang tầng 1 trên graph Mappedin. Cần kiểm tra kết nối cửa/thang của khu này.'
            : e?.message==='ARRIVAL_PROJECTED_GATE_UNROUTABLE'?'Chưa có tuyến Mappedin từ đúng tọa độ gate đối chiếu ở tầng 1 tới băng chuyền. Cần kiểm tra graph tại vị trí này.'
            : e?.message==='ARRIVAL_CORRIDOR_UNAVAILABLE'?'Chưa tìm thấy lối đến tầng 1 khả dụng cho gate cầu ống lồng này; không dùng lối khởi hành tầng 2 thay thế.'
            : /^(ARRIVAL_|INVALID_ARRIVAL_)/.test(e?.code || e?.message || '')
            ? 'Dữ liệu sân bay, tọa độ hoặc mã tuyến chưa hợp lệ để mô phỏng chặng bay. Vui lòng kiểm tra chuyến bay đã chọn.'
            : e?.message || 'Không thể vẽ tuyến indoor.');
          return null;
        }
      };
      const applySelection = document.createElement('button');
      applySelection.type='button';
      applySelection.textContent='Áp dụng cửa đã chọn';
      // The common origin/via/destination fields own outdoor endpoints too.
      // Reapplying flight doors retains those endpoints around the flight plan.
      const routeFromSelection = async () => {
        if (flight.ArrDep === 'D') {
          const payload = await fetchNavigationTargets(flight.FlightId);
          const prepared = await prepareDepartureRoute(payload);
          if (prepared) closeModal();
          return prepared;
        }
        const outdoorOrigin=flight.ArrDep!=='A' && isOutdoorJourneyNode(context.wayfindingOrigin) && !isArrivalAirOrigin(context.wayfindingOrigin)?context.wayfindingOrigin:null;
        const outdoorDestination=isOutdoorJourneyNode(context.wayfindingDestination)?context.wayfindingDestination:null;
        const completedRoute = await drawFlightIndoorJourney();
        if(!completedRoute?.coordinates?.length || completedRoute!==context.latestAirportRoute)return null;
        const arrival = completedRoute.flightJourneyPreview?.arrival;
        if(arrival){
          const origin=arrival.origin;
          const indoorDestination=context.wayfindingDestination;
          context.arrivalFlightContext={...arrival,origin};
          context.wayfindingOrigin=origin;
          context.wayfindingStopovers=[arrival.gate,...context.wayfindingStopovers,
            ...(outdoorDestination?[indoorDestination]:[])];
          context.wayfindingDestination=outdoorDestination||indoorDestination;
          updateWayfindingUI();
          const expectedVersion=context.airportRouteVersion+1;
          await drawNavigation();
          if(context.airportRouteVersion!==expectedVersion || !context.latestAirportRoute)return null;
        }else if(outdoorOrigin||outdoorDestination){
          const indoorOrigin=context.wayfindingOrigin,indoorDestination=context.wayfindingDestination;
          context.wayfindingStopovers=[...(outdoorOrigin?[indoorOrigin]:[]),...context.wayfindingStopovers,
            ...(outdoorDestination?[indoorDestination]:[])];
          context.wayfindingOrigin=outdoorOrigin||indoorOrigin;
          context.wayfindingDestination=outdoorDestination||indoorDestination;
          updateWayfindingUI();
          const expectedVersion=context.airportRouteVersion+1;
          await drawNavigation();
          if(context.airportRouteVersion!==expectedVersion||!context.latestAirportRoute)return null;
        }
        const host=document.getElementById('journey-flight-details');
        if(host){details.open=false;host.replaceChildren(details,applySelection);}
        // The flight modal may be opened while the desktop sidebar is collapsed.
        // Reveal the first actual step after rendering so the itinerary and the
        // route audit above it do not hide all instructions below the viewport.
        if(sidebarEl?.classList.contains('sidebar-collapsed')) {
          expandSidebar(false, true, { preserveCamera: true, instant: true });
        }
        const visibleRoute=context.latestAirportRoute;
        const revealFirstStep=()=>{
          if(context.latestAirportRoute!==visibleRoute) return;
          const scroller=document.getElementById('sidebar-content');
          const firstStep=document.querySelector<HTMLElement>('#instructions-list .instruction-step, #full-journey-steps li');
          if(!scroller || !firstStep) return;
          const targetTop=firstStep.getBoundingClientRect().top-scroller.getBoundingClientRect().top+scroller.scrollTop-12;
          scroller.scrollTop=Math.max(0,targetTop);
        };
        // Scroll in the same task that opens the sidebar so the instructions
        // are visible even before the next animation frame is rendered.
        revealFirstStep();
        requestAnimationFrame(revealFirstStep);
        return context.latestAirportRoute;
      };
      applySelection.addEventListener('click',()=>void routeFromSelection().catch((error:any)=>{
        if(error?.message!=='ROUTE_SUPERSEDED') showFlightMessage(error?.message || 'Không thể áp dụng cửa đã chọn.');
      }));
      // The flight card's existing navigation action starts the selected-door
      // journey. The accordion only describes stages and lets users choose
      // access points; map modes and instructions belong to the sidebar.
      return {details,routeFromSelection,prepareDepartureRoute};
    };

    const routeBetweenObjects = async (originObj: any, destinationObj: any, flightContext: any = null, entranceObj: any = null) => {
      if (!destinationObj) return false;
      const plan = buildFlightWayfindingPlan({
        action: 'route',
        isKioskMode: kioskRuntime.isKioskMode,
        kioskOrigin: getEffectiveWayfindingOrigin(kioskRuntime, null),
        currentOrigin: context.wayfindingOrigin,
        checkin: originObj,
        entrance: entranceObj,
        gate: destinationObj,
        flightContext, journeyContext: context.airportJourneyPreferences
      });
      if (!kioskRuntime.isKioskMode && (!entranceObj || !originObj)) return false;
      clearNavigation();
      context.arrivalFlightContext = null;
      context.wayfindingOrigin = plan.origin;
      context.wayfindingDestination = plan.destination;
      context.wayfindingStopovers = [...plan.stopovers];
      context.airportJourneyPreferences = plan.journeyContext || context.airportJourneyPreferences;
      context.airportJourneyPreferences = {...context.airportJourneyPreferences, requireProcedure:false};
      updateWayfindingUI();
      updateHighlights();
      switchToDirectionsTab();
      if (!context.wayfindingOrigin) {
        // Desktop starts with two fixed stops and asks the passenger for origin.
        if (sidebarEl?.classList.contains('sidebar-collapsed')) expandSidebar(false, true, {preserveCamera:true,instant:true});
        (window as any).startSelectingNode('origin');
        return true;
      }
      const routeDrawn = await drawNavigation();
      if (!routeDrawn) return false;

      // Auto-focus on origin to start the journey
      await openInfoForObject(context.wayfindingOrigin);
      return true;
    };

    const routeFromArrivalGateToBelt = async (gateObj: any, beltObj: any, flightContext: any) => {
      if (!gateObj || !beltObj) return false;
      const plan = buildFlightWayfindingPlan({
        action: 'arrival-route', gate: gateObj, belt: beltObj, flightContext,
        journeyContext: context.airportJourneyPreferences
      });
      context.wayfindingOrigin = plan.origin;
      context.wayfindingDestination = plan.destination;
      context.wayfindingStopovers = [];
      context.airportJourneyPreferences = plan.journeyContext || context.airportJourneyPreferences;
      updateWayfindingUI();
      updateHighlights();
      switchToDirectionsTab();
      await drawNavigation();
      await openInfoForObject(gateObj);
      return true;
    };

    const navigateToDestinationFromCurrentContext = async (
      destinationObj: any,
      action: 'checkin' | 'gate' | 'belt',
      flightContext: any = null
    ) => {
      if (!destinationObj) return false;
      const plan = buildFlightWayfindingPlan({
        action,
        isKioskMode: kioskRuntime.isKioskMode,
        kioskOrigin: getEffectiveWayfindingOrigin(kioskRuntime, context.wayfindingOrigin),
        currentOrigin: context.wayfindingOrigin,
        checkin: action === 'checkin' ? destinationObj : null,
        gate: action === 'gate' ? destinationObj : null,
        belt: action === 'belt' ? destinationObj : null,
        flightContext, journeyContext: context.airportJourneyPreferences
      });
      context.wayfindingOrigin = plan.origin;
      context.wayfindingDestination = plan.destination;
      context.wayfindingStopovers = [...plan.stopovers];
      context.airportJourneyPreferences = plan.journeyContext || context.airportJourneyPreferences;
      updateWayfindingUI();
      updateHighlights();
      switchToDirectionsTab();
      if (context.wayfindingOrigin) {
        const routeDrawn = await drawNavigation();
        if (!routeDrawn) return false;
      } else {
        await openInfoForObject(destinationObj);
      }
      return true;
    };

    const fetchNavigationTargets = async (flightId: number): Promise<FlightNavigationPayload> => {
      try {
        const response = await fetch(`${flightApiBaseUrl}/flights/${flightId}/navigation-targets`, {signal: AbortSignal.timeout(15000)});
        if (!response.ok) throw new Error('FLIGHT_NAVIGATION_UNAVAILABLE');
        return await response.json();
      } catch {
        throw new Error(TranslationManager.t('error_nav_data', 'Không lấy được dữ liệu điều hướng chuyến bay'));
      }
    };

    const fetchFlightPath = async (flightId: number) => {
      try {
        const response=await fetch(`${flightApiBaseUrl}/flights/${flightId}/path`,{signal:AbortSignal.timeout(20000)});
        if(!response.ok)throw new Error('FLIGHT_PATH_SERVICE_UNAVAILABLE');
        const payload=await response.json();
        return payload.path;
      } catch {
        return {source:'unavailable',status:'unavailable',segments:[],reason:'FLIGHT_PATH_SERVICE_UNAVAILABLE'};
      }
    };

    const showFlightMessage = (message: string) => {
      error.textContent = message;
      error.classList.remove('hidden');
    };

    const renderFlights = () => {
      const filteredFlights = state.flights.filter((flight) => {
        const meta = canonicalizeStatusUi(flight);
        return state.status === 'ALL' || (meta.fidsKey ?? meta.key) === state.status;
      });

      updateSummary(filteredFlights.length);
      container.innerHTML = '';
      loading.classList.add('hidden');
      error.classList.add('hidden');
      empty.classList.toggle('hidden', filteredFlights.length > 0);
      container.classList.toggle('hidden', filteredFlights.length === 0);

      filteredFlights.forEach((flight) => {
        const meta = canonicalizeStatusUi(flight);
        const tags: string[] = [];

        if (flight.TrafficClass) {
          const trafficLabel = flight.TrafficClass === 'domestic' ? 'Quốc nội' : 'Quốc tế';
          tags.push(`<span class="flight-card-tag">${trafficLabel} · dữ liệu tài nguyên demo</span>`);
        }

        // GATE TAG
        const assignedGate = flight.ArrDep === 'A' ? (flight.AGATE ?? flight.Gate) : (flight.DGATE ?? flight.Gate);
        if (assignedGate) {
          const gateObj = resolveGateObjectStrict(flight);
          const gateLabel = gateObj ? TranslationManager.getName(gateObj) : `${TranslationManager.t('flight_gate_tag', 'Cửa')} ${assignedGate}`;
          tags.push(`<span class="flight-card-tag gate">${gateLabel}</span>`);
        }

        // CHECK-IN TAG
        if (flight.CheckInIsland && flight.CheckInCounterSpec) {
          const islandLabel = TranslationManager.t('flight_checkin_tag', 'Đảo');
          const counterLabel = TranslationManager.t('flight_counter_tag', 'Quầy');
          tags.push(`<span class="flight-card-tag checkin">${islandLabel} ${flight.CheckInIsland} - ${counterLabel} ${flight.CheckInCounterSpec}</span>`);
        }

        // BELT TAG
        if (flight.Belt) {
          const beltObj = resolveBeltObjectStrict(flight);
          const beltLabel = beltObj ? TranslationManager.getName(beltObj) : `${TranslationManager.t('flight_belt_tag', 'Băng chuyền')} ${flight.Belt}`;
          tags.push(`<span class="flight-card-tag belt">${beltLabel}</span>`);
        }

        const showNavigationActions = shouldRenderFlightNavigationActions(meta);
        const departureActions = showNavigationActions ? `
          <div class="flight-card-actions">
            <button class="flight-card-action primary" data-action="checkin" data-flight-id="${flight.FlightId}" ${meta.canNavigateCheckin ? '' : 'disabled'}>${TranslationManager.t('go_to_checkin', 'Đến check-in')}</button>
            <button class="flight-card-action primary" data-action="gate" data-flight-id="${flight.FlightId}" ${meta.canNavigateGate ? '' : 'disabled'}>${TranslationManager.t('go_to_gate', 'Đến gate')}</button>
            <button class="flight-card-action accent" data-action="route" data-flight-id="${flight.FlightId}" ${(meta.canNavigateGate && meta.canNavigateCheckin) ? '' : 'disabled'}>${TranslationManager.t('find_route', 'Tìm đường')}</button>
          </div>
        ` : '';

        const arrivalActions = showNavigationActions ? `
          <div class="flight-card-actions flight-card-actions--arrival">
            <button class="flight-card-action primary" data-action="gate" data-flight-id="${flight.FlightId}" ${meta.canNavigateGate ? '' : 'disabled'}>Đến gate đến</button>
            <button class="flight-card-action primary" data-action="belt" data-flight-id="${flight.FlightId}" ${meta.canNavigateBelt ? '' : 'disabled'}>${TranslationManager.t('go_to_belt', 'Đến băng chuyền')}</button>
            <button class="flight-card-action accent" data-action="arrival-route" data-flight-id="${flight.FlightId}" title="Xem tuyến hành khách đến qua các cửa đã chọn; các điểm kiểm soát cần xác minh" ${(meta.canNavigateGate && meta.canNavigateBelt) ? '' : 'disabled'}>Tìm đường</button>
          </div>
        ` : '';

        const statusBlockedMessage = meta.navigationBlockedByStatus
          // A callback preserves literal $&, $$, $` and $' in dictionary text.
          ? `<div class="flight-card-message">${escapeFlightStatusHtml(TranslationManager.t('nav_blocked_by_status', 'Tính năng dẫn đường tạm khóa do trạng thái: {status}').replace('{status}', () => meta.label))}</div>`
          : '';
        const navigationIssues = getNavigationDataIssues(flight);
        const mappingMessage = (!meta.navigationBlockedByStatus && navigationIssues.length > 0)
          ? `<div class="flight-card-message">${navigationIssues.join(' ')}</div>`
          : '';

        const card = document.createElement('article');
        card.className = `flight-card status-${meta.tone}`;
        card.innerHTML = `
          <div class="flight-card-header">
            <div>
              <div class="flight-card-title-wrap">
                <div class="flight-card-title">${flight.FlightNo}</div>
                <div class="flight-card-route">${flight.Route || 'N/A'}</div>
              </div>
              ${flight.Airline ? `<div class="flight-card-subhead">${flight.Airline}</div>` : ''}
            </div>
            <div class="flight-card-status-badge status-${meta.tone}">${escapeFlightStatusHtml(meta.label)}</div>
          </div>
          <div class="flight-card-times">
            <div class="flight-time-block"><div class="flight-time-label">${state.mode === 'D' ? TranslationManager.t('SOBT', 'SOBT') : TranslationManager.t('STA', 'STA')}</div><div class="flight-time-value">${formatTimeValue(flight.ScheduledTime)}</div></div>
            <div class="flight-time-block"><div class="flight-time-label">${state.mode === 'D' ? TranslationManager.t('ETOT', 'ETOT') : TranslationManager.t('ETA', 'ETA')}</div><div class="flight-time-value">${formatTimeValue(flight.EstimatedTime)}</div></div>
            <div class="flight-time-block"><div class="flight-time-label">${state.mode === 'D' ? TranslationManager.t('ATOT', 'ATOT') : TranslationManager.t('ALDT', 'ALDT')}</div><div class="flight-time-value">${formatTimeValue(flight.ActualTime)}</div></div>
          </div>
          <div class="flight-card-tags">${tags.join('')}</div>
          ${state.mode === 'D' ? departureActions : arrivalActions}
          ${statusBlockedMessage}
          ${mappingMessage}
        `;

        // Preview is available even for historical/closed flights; route buttons
        // above retain their existing operational status checks.
        const flightPreview = createFlightJourneyPreview(flight);
        card.append(flightPreview.details);

        card.querySelectorAll('[data-action]').forEach((button) => {
          button.addEventListener('click', async () => {
            const action = (button as HTMLElement).getAttribute('data-action');
            const flightId = Number((button as HTMLElement).getAttribute('data-flight-id'));
            if (!action || !Number.isFinite(flightId)) return;
            try {
              error.classList.add('hidden');
              error.textContent = '';
              const payload = await fetchNavigationTargets(flightId);
              if (!payload.flight) throw new Error(TranslationManager.t('error_flight_not_found', 'Không tìm thấy dữ liệu chuyến bay'));
              if (action === 'gate') {
                if (!(payload.flight.ArrDep === 'A' ? (payload.flight.AGATE ?? payload.flight.Gate) : (payload.flight.DGATE ?? payload.flight.Gate))) throw new Error(TranslationManager.t('issue_missing_gate', 'Chuyến bay chưa có dữ liệu gate.'));
                if (!payload.flight.Gate_MappedinID && !payload.flight.HasGateNavigation) throw new Error(TranslationManager.t('issue_no_gate_mapping', 'Chưa cấu hình mapping gate cho chuyến bay này.'));
                const gateObject = resolveGateObjectStrict(payload.flight);
                if (!gateObject) throw new Error(TranslationManager.t('error_gate_not_found', 'Không tìm thấy gate trên bản đồ'));
                const routeFound = await navigateToDestinationFromCurrentContext(gateObject, 'gate', payload.flight);
                if (!routeFound) throw new Error(TranslationManager.t('not_found', 'Không tìm thấy đường đi phù hợp. Vui lòng liên hệ quầy thông tin để biết thêm thông tin chi tiết.'));
                await openInfoForObject(gateObject);
                closeModal();
                return;
              }
              if (action === 'checkin') {
                if (!payload.flight.CheckInIsland || !payload.flight.CheckInCounterSpec) throw new Error(TranslationManager.t('issue_missing_checkin', 'Chuyến bay chưa có dữ liệu check-in.'));
                if (!payload.flight.HasCheckInMapping) throw new Error(TranslationManager.t('issue_no_checkin_mapping', 'Chưa cấu hình mapping check-in cho chuyến bay này.'));
                const checkinObject = resolveAssignedCheckIn(payload.flight,payload.counters || []);
                if (!checkinObject) throw new Error(TranslationManager.t('error_checkin_not_found', 'Không tìm thấy check-in trên bản đồ'));
                const routeFound = await navigateToDestinationFromCurrentContext(checkinObject, 'checkin', payload.flight);
                if (!routeFound) throw new Error(TranslationManager.t('not_found', 'Không tìm thấy đường đi phù hợp. Vui lòng liên hệ quầy thông tin để biết thêm thông tin chi tiết.'));
                await openInfoForObject(checkinObject);
                closeModal();
                return;
              }
              if (action === 'route') {
                if (!(payload.flight.DGATE ?? payload.flight.Gate)) throw new Error(TranslationManager.t('issue_missing_gate', 'Chuyến bay chưa có dữ liệu gate.'));
                if (!payload.flight.CheckInIsland || !payload.flight.CheckInCounterSpec) throw new Error(TranslationManager.t('issue_missing_checkin', 'Chuyến bay chưa có dữ liệu check-in.'));
                if (!payload.flight.Gate_MappedinID && !payload.flight.HasGateNavigation) throw new Error(TranslationManager.t('issue_no_gate_mapping', 'Chưa cấu hình mapping gate cho chuyến bay này.'));
                if (!payload.flight.HasCheckInMapping) throw new Error(TranslationManager.t('issue_no_checkin_mapping', 'Chưa cấu hình mapping check-in cho chuyến bay này.'));
                const gateObject = resolveGateObjectStrict(payload.flight);
                const checkinObject = resolveAssignedCheckIn(payload.flight,payload.counters || []);
                if (!gateObject || !checkinObject) throw new Error(TranslationManager.t('error_missing_route_points', 'Thiếu gate hoặc check-in để tạo đường đi'));
                const routeFound = await flightPreview.prepareDepartureRoute(payload);
                if (!routeFound) throw new Error(TranslationManager.t('not_found', 'Không tìm thấy đường đi phù hợp. Vui lòng liên hệ quầy thông tin để biết thêm thông tin chi tiết.'));
                closeModal();
                return;
              }
              if (action === 'arrival-route') {
                if (payload.flight.ArrDep !== 'A') throw new Error('Đây không phải chuyến bay đến.');
                const gateObject = resolveGateObjectStrict(payload.flight);
                const beltObject = resolveBeltObjectStrict(payload.flight);
                if (!gateObject || !beltObject) throw new Error('Chưa có mapping gate đến hoặc băng chuyền.');
                await flightPreview.routeFromSelection();
                return;
              }
              if (action === 'belt') {
                if (!payload.flight.Belt) throw new Error(TranslationManager.t('issue_missing_belt', 'Chuyến bay chưa có dữ liệu băng chuyền.'));
                if (!payload.flight.Belt_MappedinID && !payload.flight.HasBeltNavigation) throw new Error(TranslationManager.t('issue_no_belt_mapping', 'Chưa cấu hình mapping băng chuyền cho chuyến bay này.'));
                const beltObject = resolveBeltObjectStrict(payload.flight);
                if (!beltObject) throw new Error(TranslationManager.t('error_belt_not_found', 'Không tìm thấy băng chuyền trên bản đồ'));
                const routeFound = await navigateToDestinationFromCurrentContext(beltObject, 'belt', payload.flight);
                if (!routeFound) throw new Error(TranslationManager.t('not_found', 'Không tìm thấy đường đi phù hợp. Vui lòng liên hệ quầy thông tin để biết thêm thông tin chi tiết.'));
                await openInfoForObject(beltObject);
                closeModal();
              }
            } catch (err: any) {
              console.error('[FlightInfo] action failed:', err);
              showFlightMessage(err?.message || TranslationManager.t('error_flight_action', 'Không thực hiện được thao tác chuyến bay'));
            }
          });
        });

        container.appendChild(card);
      });
    };

    let flightListRequestVersion = 0;
    let flightListController: AbortController | null = null;
    const loadFlights = async () => {
      const requestVersion = ++flightListRequestVersion;
      flightListController?.abort();
      const controller = new AbortController();
      flightListController = controller;
      const timer = setTimeout(() => controller.abort(), 15000);
      loading.classList.remove('hidden');
      error.classList.add('hidden');
      empty.classList.add('hidden');
      container.classList.add('hidden');
      try {
        state.date = clampFlightDateToAllowedRange(state.date);
        updateDateText();
        const params = new URLSearchParams();
        params.set('date', clampFlightDateToAllowedRange(state.date));
        params.set('arrDep', state.mode);
        if (state.search.trim()) params.set('search', state.search.trim());
        const response = await fetch(`${flightApiBaseUrl}/flights?${params.toString()}`, {signal: controller.signal});
        if (!response.ok) {
          throw new Error('FLIGHT_DATA_UNAVAILABLE');
        }
        const flights = await response.json();
        if (!Array.isArray(flights)) throw new Error('FLIGHT_DATA_UNAVAILABLE');
        if (requestVersion !== flightListRequestVersion) return;
        state.flights = flights;
        renderStatusOptions();
        renderFlights();
      } catch (err: any) {
        if (requestVersion !== flightListRequestVersion) return;
        console.error('[FlightInfo] Failed to load flights:', err);
        state.flights = [];
        updateSummary(0);
        container.innerHTML = '';
        loading.classList.add('hidden');
        empty.classList.add('hidden');
        container.classList.add('hidden');
        error.textContent = TranslationManager.t(
          'flight_data_unavailable',
          'Hiện chưa có dữ liệu chuyến bay. Vui lòng thử lại sau.'
        );
        error.classList.remove('hidden');
      } finally {
        clearTimeout(timer);
        if (flightListController === controller) flightListController = null;
      }
    };

    const flightFilterAccordion = bindMobileFlightFilterAccordion({
      toggle: filterToggle,
      body: modalBody,
      chevron: filterChevron
    });

    const openModal = () => {
      flightFilterAccordion.setExpanded(false);
      modal.classList.remove('hidden');
      updateTabState();
      updateDateText();
      renderStatusOptions();
      void loadFlights();
    };

    const closeModal = () => {
      flightNavigationGuard.invalidate();
      // Closing the modal also retires any list response still in flight.
      ++flightListRequestVersion;
      flightListController?.abort();
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      modal.classList.add('hidden');
    };

    const setMode = (mode: 'A' | 'D') => {
      if (state.mode === mode) return;
      state.mode = mode;
      state.status = 'ALL';
      updateTabState();
      renderStatusOptions();
      void loadFlights();
    };

    let searchTimer: ReturnType<typeof setTimeout> | null = null;
    updateDateText();
    renderStatusOptions();

    flightBtn.addEventListener('click', openModal);
    closeBtn.addEventListener('click', closeModal);
    closeFooterBtn.addEventListener('click', closeModal);
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closeModal();
    });
    departureTab.addEventListener('click', () => setMode('D'));
    arrivalTab.addEventListener('click', () => setMode('A'));
    dateDisplay.addEventListener('click', (e) => {
      e.stopPropagation();
      const calendarDropdown = modal.querySelector('.calendar-dropdown') as HTMLDivElement | null;
      if (calendarDropdown && !calendarDropdown.classList.contains('hidden')) {
        calendarDropdown.classList.add('hidden');
      } else {
        // Reset calendar view to currently selected date
        currentCalendarDate = new Date(state.date);
        renderCalendar();
        modal.querySelector('.calendar-dropdown')?.classList.remove('hidden');
      }
    });

    // Close calendar on outside click
    document.addEventListener('click', (e) => {
      const calendarDropdown = modal.querySelector('.calendar-dropdown') as HTMLDivElement | null;
      if (calendarDropdown && !calendarDropdown.contains(e.target as Node) && !dateDisplay.contains(e.target as Node)) {
        calendarDropdown.classList.add('hidden');
      }
    });
    dateInput.addEventListener('change', () => {
      state.date = clampFlightDateToAllowedRange(dateInput.value || state.date);
      updateDateText();
      void loadFlights();
    });
    searchInput.addEventListener('input', () => {
      state.search = searchInput.value || '';
      // Invalidate the previous response immediately, before debounce expires.
      ++flightListRequestVersion;
      flightListController?.abort();
      container.classList.add('hidden');
      loading.classList.remove('hidden');
      empty.classList.add('hidden');
      error.classList.add('hidden');
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void loadFlights(), 250);
    });
    statusFilter.addEventListener('change', () => {
      state.status = statusFilter.value || 'ALL';
      renderFlights();
    });

    // Listen for language changes to refresh the modal UI
    window.addEventListener('language-change', () => {
      if (!modal.classList.contains('hidden')) {
        updateDateText();
        renderStatusOptions();
        renderFlights();

        // Also re-render calendar if it's open to update localized headers/days
        const calendarDropdown = modal.querySelector('.calendar-dropdown') as HTMLDivElement | null;
        if (calendarDropdown && !calendarDropdown.classList.contains('hidden')) {
          renderCalendar();
        }
      }
    });
}
