export const OPENING_HOURS_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const DEFAULT_CLOSING_SOON_MINUTES = 30;
export const OPENING_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export type OpeningWeekday = typeof OPENING_WEEKDAYS[number];
export type OpeningInterval = { open: string; close: string };
export type OpeningException = { date: string; closed: true } | { date: string; intervals: OpeningInterval[] };
export type OpeningClosure = { startAt: string; endAt: string };
export type OpeningSchedule = {
    weekly: Partial<Record<OpeningWeekday, OpeningInterval[]>>;
    startsAt?: string;
    exceptions?: OpeningException[];
    temporaryClosures?: OpeningClosure[];
    closingSoonMinutes?: number;
};
export type OpeningStatus = {
    state: 'unknown' | 'open' | 'closed' | 'closing-soon';
    nextChangeAt: string | null;
    asOf: string;
};

type Range = { start: number; end: number };
type DayHours = { today: Range[]; overnight: Range[] };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const EMPTY_HOURS: DayHours = { today: [], overnight: [] };
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;
const INSTANT_ZONE_PATTERN = /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const MIN_INSTANT = Date.parse('0001-01-01T00:00:00Z');
const MAX_INSTANT = Date.parse('9999-12-31T23:59:59.999Z');
const WEEKDAY_LABELS = ['Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy', 'Chủ nhật'];
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function invalid(message: string): never {
    throw Object.assign(new Error(message), { status: 400 });
}

function record(input: unknown, keys: readonly string[], label: string): Record<string, unknown> {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) invalid(`${label} không hợp lệ.`);
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) invalid(`${label} không hợp lệ.`);
    if (Object.keys(input).some(key => !keys.includes(key))) invalid(`${label} có trường không được hỗ trợ.`);
    return input as Record<string, unknown>;
}

function list(input: unknown, label: string): unknown[] {
    if (!Array.isArray(input)) invalid(`${label} phải là một danh sách.`);
    return Array.from(input);
}

function calendarDay(input: unknown, label: string): number {
    if (typeof input !== 'string' || !DATE_PATTERN.test(input) || input.startsWith('0000')) {
        invalid(`${label} phải là ngày hợp lệ theo định dạng YYYY-MM-DD.`);
    }
    const timestamp = Date.parse(`${input}T00:00:00Z`);
    if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== input) {
        invalid(`${label} phải là ngày hợp lệ theo định dạng YYYY-MM-DD.`);
    }
    return timestamp;
}

function instant(input: unknown, label: string): number {
    if (typeof input !== 'string') invalid(`${label} phải có ngày, giờ và múi giờ.`);
    const zone = INSTANT_ZONE_PATTERN.exec(input);
    if (!zone || !LOCAL_DATE_TIME_PATTERN.test(input.slice(0, zone.index))) {
        invalid(`${label} phải có ngày, giờ và múi giờ.`);
    }
    calendarDay(input.slice(0, 10), label);
    const timestamp = Date.parse(input);
    if (!(MIN_INSTANT <= timestamp && timestamp <= MAX_INSTANT)) {
        invalid(`${label} phải thuộc khoảng năm 0001 đến 9999 theo UTC.`);
    }
    return timestamp;
}

function clockTime(value: string): number {
    return (Number(value.slice(0, 2)) * 60 + Number(value.slice(3))) * MINUTE;
}

function validateIntervals(input: unknown, label: string): OpeningInterval[] {
    return list(input, label).map(value => {
        const { open, close } = record(value, ['open', 'close'], `Khung giờ của ${label}`);
        if (typeof open !== 'string' || !CLOCK_PATTERN.test(open) || typeof close !== 'string'
            || !(CLOCK_PATTERN.test(close) || close === '24:00')) {
            invalid(`Giờ mở và giờ đóng của ${label} phải theo định dạng HH:MM. Chỉ giờ đóng được dùng 24:00.`);
        }
        if (open === close) invalid(`Giờ mở và giờ đóng của ${label} phải khác nhau.`);
        return { open, close };
    }).sort((a, b) => clockTime(a.open) - clockTime(b.open));
}

function splitIntervals(intervals: OpeningInterval[]): DayHours {
    const result: DayHours = { today: [], overnight: [] };
    for (const { open, close } of intervals) {
        const start = clockTime(open);
        const end = clockTime(close);
        result.today.push({ start, end: end < start ? DAY : end });
        if (end < start && end > 0) result.overnight.push({ start: 0, end });
    }
    return result;
}

function assertNoOverlap(ranges: Range[], label: string) {
    ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i++) {
        if (ranges[i].start < ranges[i - 1].end) invalid(`Các khung giờ của ${label} bị chồng lấn.`);
    }
}

function mergeRanges(ranges: Range[]): Range[] {
    const merged: Range[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
        const previous = merged[merged.length - 1];
        if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
        else merged.push({ ...range });
    }
    return merged;
}

function iso(timestamp: number): string {
    return new Date(timestamp).toISOString();
}

function weekdayIndex(day: number): number {
    return (new Date(day).getUTCDay() + 6) % 7;
}

function compileDays(schedule: OpeningSchedule) {
    const weekly = OPENING_WEEKDAYS.map(key => splitIntervals(schedule.weekly[key] ?? []));
    const exceptions = new Map((schedule.exceptions ?? []).map(item => [
        Date.parse(`${item.date}T00:00:00Z`), 'closed' in item ? EMPTY_HOURS : splitIntervals(item.intervals)
    ] as const));
    function rangesOn(day: number): Range[] {
        const override = exceptions.get(day);
        if (override) return [...override.today];
        const previous = day - DAY;
        const carry = exceptions.get(previous) ?? weekly[weekdayIndex(previous)];
        return [...weekly[weekdayIndex(day)].today, ...carry.overnight];
    }
    return { weekly, exceptions, rangesOn };
}

/** A null schedule keeps the structured status unknown. Invalid input throws a 400 error. */
export function validateOpeningSchedule(input: unknown): OpeningSchedule | null {
    if (input === null) return null;
    const fields = record(input, ['weekly', 'exceptions', 'temporaryClosures', 'closingSoonMinutes', 'startsAt'], 'Lịch hoạt động');
    const weeklyInput = record(fields.weekly, OPENING_WEEKDAYS, 'Lịch tuần');
    const weekly: OpeningSchedule['weekly'] = {};
    for (const [i, key] of OPENING_WEEKDAYS.entries()) {
        if (!Object.prototype.hasOwnProperty.call(weeklyInput, key)) continue;
        const intervals = validateIntervals(weeklyInput[key], WEEKDAY_LABELS[i]);
        if (intervals.length) weekly[key] = intervals;
    }

    const dates = new Set<string>();
    const exceptions = list(fields.exceptions === undefined ? [] : fields.exceptions, 'Lịch ngoại lệ').map((value): OpeningException => {
        const item = record(value, ['date', 'closed', 'intervals'], 'Ngoại lệ');
        calendarDay(item.date, 'Ngày ngoại lệ');
        const date = item.date as string;
        if (dates.has(date)) invalid(`Ngày ${date} chỉ được có một ngoại lệ.`);
        dates.add(date);
        if (item.closed === true && item.intervals === undefined) return { date, closed: true };
        if (item.closed !== undefined && item.closed !== false) invalid(`Ngoại lệ ngày ${date} phải chọn đóng cửa hoặc nhập khung giờ riêng.`);
        const intervals = validateIntervals(item.intervals, `ngày ${date}`);
        if (!intervals.length) invalid(`Hãy thêm khung giờ riêng cho ngày ${date} hoặc chọn đóng cả ngày.`);
        return { date, intervals };
    }).sort((a, b) => a.date < b.date ? -1 : 1);

    const closures = list(fields.temporaryClosures === undefined ? [] : fields.temporaryClosures, 'Lịch đóng tạm').map(value => {
        const item = record(value, ['startAt', 'endAt'], 'Khoảng đóng tạm');
        const start = instant(item.startAt, 'Thời điểm bắt đầu đóng tạm');
        const end = instant(item.endAt, 'Thời điểm kết thúc đóng tạm');
        if (!(start < end)) invalid('Thời điểm kết thúc đóng tạm phải sau thời điểm bắt đầu.');
        return { start, end };
    });
    const temporaryClosures = mergeRanges(closures).map(({ start, end }) => ({ startAt: iso(start), endAt: iso(end) }));

    const closingSoonMinutes = fields.closingSoonMinutes === undefined ? DEFAULT_CLOSING_SOON_MINUTES : fields.closingSoonMinutes;
    if (typeof closingSoonMinutes !== 'number' || !Number.isInteger(closingSoonMinutes) || closingSoonMinutes < 0 || closingSoonMinutes > 1440) {
        invalid('Ngưỡng sắp đóng cửa phải là số phút nguyên từ 0 đến 1440.');
    }

    const schedule: OpeningSchedule = { weekly, exceptions, temporaryClosures, closingSoonMinutes };
    if (fields.startsAt !== undefined) {
        schedule.startsAt = iso(instant(fields.startsAt, 'Thời điểm bắt đầu hoạt động'));
    }
    const days = compileDays(schedule);
    for (const [i, day] of days.weekly.entries()) {
        const previous = days.weekly[(i + 6) % 7];
        assertNoOverlap([...day.today, ...previous.overnight], WEEKDAY_LABELS[i]);
    }
    for (const day of days.exceptions.keys()) {
        assertNoOverlap(days.rangesOn(day), `ngày ${iso(day).slice(0, 10)}`);
        const followingDay = day + DAY;
        const nextRanges = days.rangesOn(followingDay);
        // An overnight exception adds no hours to a day already open from midnight to midnight.
        // The full day's own intervals are still checked separately.
        if (!nextRanges.some(range => range.start === 0 && range.end === DAY)) {
            assertNoOverlap(nextRanges, `ngày ${iso(followingDay).slice(0, 10)}`);
        }
    }
    return schedule;
}

function zonedClock(timezone: string) {
    let formatter = offsetFormatters.get(timezone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, timeZoneName: 'longOffset' });
        offsetFormatters.set(timezone, formatter);
    }
    const zoneFormatter = formatter;
    const offsets = new Map<number, number>();
    function offsetAt(timestamp: number): number {
        const second = Math.floor(timestamp / 1000) * 1000;
        const cached = offsets.get(second);
        if (cached !== undefined) return cached;
        const zone = zoneFormatter.formatToParts(second).find(part => part.type === 'timeZoneName')?.value;
        const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(zone ?? '');
        if (!match && zone !== 'GMT') invalid('Không thể xác định độ lệch của múi giờ.');
        const offset = match
            ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0)) * 1000
            : 0;
        offsets.set(second, offset);
        return offset;
    }
    function localAt(timestamp: number): number {
        return timestamp + offsetAt(timestamp);
    }
    function dayAt(timestamp: number): number {
        return Math.floor(localAt(timestamp) / DAY) * DAY;
    }
    function offsetSegments(day: number) {
        const segments: (Range & { offset: number })[] = [];
        let start = day - DAY;
        let offset = offsetAt(start);
        const end = day + 2 * DAY;
        for (let sample = start + DAY / 2; sample <= end; sample += DAY / 2) {
            const sampleOffset = offsetAt(sample);
            if (sampleOffset === offset) continue;
            let left = sample - DAY / 2;
            let right = sample;
            while (right - left > 1000) {
                const mid = Math.floor((left + right) / 2000) * 1000;
                if (offsetAt(mid) === offset) left = mid;
                else right = mid;
            }
            segments.push({ start, end: right, offset });
            start = right;
            offset = sampleOffset;
        }
        segments.push({ start, end, offset });
        return segments;
    }
    return { localAt, dayAt, offsetSegments };
}

export function formatOpeningLocalDateTime(value: string, timezone = OPENING_HOURS_TIMEZONE): string {
    return iso(zonedClock(timezone).localAt(instant(value, 'Thời điểm'))).slice(0, -1);
}

export function parseOpeningLocalDateTime(value: string, timezone = OPENING_HOURS_TIMEZONE): string {
    if (typeof value !== 'string' || !LOCAL_DATE_TIME_PATTERN.test(value)) invalid('Hãy nhập ngày và giờ hợp lệ.');
    const day = calendarDay(value.slice(0, 10), 'Ngày');
    const wallTime = Date.parse(`${value}Z`);
    for (const { start, end, offset } of zonedClock(timezone).offsetSegments(day)) {
        const instant = wallTime - offset;
        if (start <= instant && instant < end) return iso(instant);
    }
    return invalid('Giờ đã nhập không tồn tại trong múi giờ này.');
}

/** nextChangeAt is the first instant the returned state changes, including entry into closing-soon. */
export function evaluateOpeningSchedule(schedule: OpeningSchedule | null, now: Date, timezone = OPENING_HOURS_TIMEZONE): OpeningStatus {
    const asOf = now.toISOString();
    if (schedule === null) return { state: 'unknown', nextChangeAt: null, asOf };

    const clock = zonedClock(timezone);
    const { exceptions, rangesOn } = compileDays(schedule);
    const startsAt = schedule.startsAt === undefined ? -Infinity : Date.parse(schedule.startsAt);
    const closures = (schedule.temporaryClosures ?? []).map(({ startAt, endAt }) => ({ start: Date.parse(startAt), end: Date.parse(endAt) }));
    const localRanges = new Map<number, Range[]>();
    function rangesForDay(day: number): Range[] {
        let ranges = localRanges.get(day);
        if (!ranges) {
            ranges = rangesOn(day);
            localRanges.set(day, ranges);
        }
        return ranges;
    }
    function isOpenAt(timestamp: number): boolean {
        if (timestamp < startsAt) return false;
        if (closures.some(range => range.start <= timestamp && timestamp < range.end)) return false;
        const local = clock.localAt(timestamp);
        const day = Math.floor(local / DAY) * DAY;
        return rangesForDay(day).some(range => day + range.start <= local && local < day + range.end);
    }

    const timestamp = now.getTime();
    const searchFrom = Math.max(timestamp, startsAt);
    const firstDay = clock.dayAt(searchFrom);
    const isOpen = isOpenAt(timestamp);
    let boundary = Infinity;
    function consider(candidate: number) {
        if (timestamp < candidate && searchFrom <= candidate && candidate < boundary
            && isOpenAt(candidate - 1) !== isOpenAt(candidate)) boundary = candidate;
    }

    // Outside exception and closure windows, two weeks cover a full weekly cycle even
    // if a clock change removes a recurring transition in one of those weeks.
    const daysToScan = new Set<number>();
    function addWeeklyWindow(day: number) {
        if (day < firstDay - DAY) return;
        for (let i = -1; i <= 14; i++) daysToScan.add(day + i * DAY);
    }
    // Starting within an open interval can create a boundary of its own.
    consider(startsAt);
    addWeeklyWindow(firstDay);
    for (const day of exceptions.keys()) addWeeklyWindow(day);
    for (const { start, end } of closures) {
        consider(start);
        consider(end);
        if (end > searchFrom) addWeeklyWindow(clock.dayAt(end));
    }

    for (const day of [...daysToScan].sort((a, b) => a - b)) {
        // Even the largest UTC offset cannot put a later day before this bound.
        if (day - DAY >= boundary) break;
        const ranges = rangesForDay(day);
        if (!ranges.length) continue;
        for (const { start, end, offset } of clock.offsetSegments(day)) {
            for (const range of ranges) {
                const openAt = Math.max(start, day + range.start - offset);
                const closeAt = Math.min(end, day + range.end - offset);
                if (openAt < closeAt) {
                    consider(openAt);
                    consider(closeAt);
                }
            }
        }
    }

    if (!Number.isFinite(boundary)) return { state: isOpen ? 'open' : 'closed', nextChangeAt: null, asOf };
    if (!isOpen) return { state: 'closed', nextChangeAt: iso(boundary), asOf };
    const closingSoonAt = boundary - (schedule.closingSoonMinutes ?? DEFAULT_CLOSING_SOON_MINUTES) * MINUTE;
    if (timestamp >= closingSoonAt) return { state: 'closing-soon', nextChangeAt: iso(boundary), asOf };
    return { state: 'open', nextChangeAt: iso(closingSoonAt), asOf };
}
