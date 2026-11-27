const campaignKinds = ['featured', 'sale', 'new', 'event'] as const;
const campaignChannels = ['web', 'kiosk', 'mobile'] as const;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxAssetRevision = 2147483647;

export type CampaignKind = typeof campaignKinds[number];
export type CampaignChannel = typeof campaignChannels[number];

export interface Partner {
    name: string;
    brand: string;
    website?: string;
    publicContact?: string;
    internalContact?: string;
    placeIds: string[];
    active: boolean;
}

export interface Campaign {
    name: string;
    descriptions?: Record<string, string>;
    kind: CampaignKind;
    startsAt: string;
    endsAt: string;
    placeIds: string[];
    channels: readonly CampaignChannel[];
    priority: number;
    sponsored: boolean;
    ctaUrl?: string;
    asset?: {assetId: string; revision: number};
    minZoom?: number;
    maxZoom?: number;
    enabled: boolean;
}

type CommerceErrorCode = 'INVALID_PARTNER' | 'INVALID_CAMPAIGN';

export class CommerceValidationError extends Error {
    readonly status = 400;

    constructor(readonly code: CommerceErrorCode, readonly field: string, message: string) {
        super(message);
        this.name = 'CommerceValidationError';
    }
}

function partnerError(field: string, message: string): never {
    throw new CommerceValidationError('INVALID_PARTNER', field, message);
}

function campaignError(field: string, message: string): never {
    throw new CommerceValidationError('INVALID_CAMPAIGN', field, message);
}

type Invalid = (field: string, message: string) => never;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function checkedObject(value: unknown, fields: readonly string[], invalid: Invalid, field = 'input') {
    if (!isPlainObject(value) || Object.keys(value).some(key => !fields.includes(key))) {
        invalid(field, field === 'asset' ? 'Tham chiếu tài nguyên không hợp lệ.' : 'Dữ liệu chứa trường không hợp lệ.');
    }
    return value;
}

function text(value: unknown, field: string, label: string, invalid: Invalid): string;
function text(value: unknown, field: string, label: string, invalid: Invalid, required: false): string | undefined;
function text(value: unknown, field: string, label: string, invalid: Invalid, required = true): string | undefined {
    if (!required && value === undefined) return undefined;
    if (typeof value !== 'string') invalid(field, `${label} phải là văn bản.`);
    const trimmed = value.trim();
    if (required && !trimmed) invalid(field, `Vui lòng nhập ${label.toLowerCase()}.`);
    return trimmed || undefined;
}

function flag(value: unknown, field: string, label: string, invalid: Invalid): boolean {
    if (typeof value !== 'boolean') invalid(field, `${label} phải là giá trị bật hoặc tắt.`);
    return value;
}

function placeIds(value: unknown, invalid: Invalid, required: boolean): string[] {
    if (!Array.isArray(value) || (required && value.length === 0)) {
        invalid('placeIds', required ? 'Hãy chọn ít nhất một địa điểm.' : 'Danh sách địa điểm không hợp lệ.');
    }
    const ids = Array.from(value, rawId => {
        const id = text(rawId, 'placeIds', 'Mã địa điểm', invalid);
        return uuidPattern.test(id) ? id.toLowerCase() : id;
    });
    return [...new Set(ids)];
}

function actionUrl(value: unknown, field: string, label: string, invalid: Invalid): string | undefined {
    const url = text(value, field, label, invalid, false);
    if (!url) return undefined;
    const message = `${label} phải là địa chỉ HTTP hoặc HTTPS đầy đủ, không chứa thông tin đăng nhập.`;
    const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
    if (!authority || authority.includes('@') || /[\s\\\u0000-\u001f\u007f]/u.test(url)) invalid(field, message);
    try {
        new URL(url);
    } catch {
        invalid(field, message);
    }
    return url;
}

export function validatePartner(input: unknown): Partner {
    const value = checkedObject(input, [
        'name', 'brand', 'website', 'publicContact', 'internalContact', 'placeIds', 'active'
    ], partnerError);
    const website = actionUrl(value.website, 'website', 'Trang web', partnerError);
    const publicContact = text(value.publicContact, 'publicContact', 'Liên hệ công khai', partnerError, false);
    const internalContact = text(value.internalContact, 'internalContact', 'Liên hệ nội bộ', partnerError, false);
    return {
        name: text(value.name, 'name', 'Tên đối tác', partnerError),
        brand: text(value.brand, 'brand', 'Tên thương hiệu', partnerError),
        placeIds: placeIds(value.placeIds, partnerError, false),
        active: flag(value.active, 'active', 'Trạng thái hoạt động', partnerError),
        ...(website ? {website} : {}),
        ...(publicContact ? {publicContact} : {}),
        ...(internalContact ? {internalContact} : {})
    };
}

const timestampPattern = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isoMilliseconds(value: string): number {
    const date = timestampPattern.exec(value)?.[1];
    // Date.parse can roll impossible calendar dates into the following month.
    if (!date || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return NaN;
    return Date.parse(value);
}

function timestamp(value: unknown, field: 'startsAt' | 'endsAt', label: string): string {
    const time = typeof value === 'string' ? isoMilliseconds(value.trim()) : NaN;
    if (!Number.isFinite(time)) campaignError(field, `${label} phải có ngày, giờ và múi giờ hợp lệ.`);
    const iso = new Date(time).toISOString();
    if (!/^\d{4}-/.test(iso)) campaignError(field, `${label} nằm ngoài phạm vi ngày hỗ trợ.`);
    return iso;
}

function member<T extends string>(
    value: unknown, allowed: readonly T[], field: string, message: string
): T {
    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
        campaignError(field, message);
    }
    return value as T;
}

function descriptions(value: unknown): Campaign['descriptions'] {
    if (value === undefined) return undefined;
    if (!isPlainObject(value)) campaignError('descriptions', 'Mô tả theo ngôn ngữ không hợp lệ.');
    const translations = new Map<string, string>();
    for (const [key, description] of Object.entries(value)) {
        const locale = key.toLowerCase();
        if (locale.length > 35 || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(locale) || translations.has(locale)) {
            campaignError('descriptions', 'Mỗi mã ngôn ngữ phải hợp lệ và xuất hiện một lần.');
        }
        if (typeof description !== 'string') campaignError('descriptions', 'Nội dung mô tả phải là văn bản.');
        translations.set(locale, description.trim());
    }
    const entries = [...translations].filter(([, description]) => description !== '');
    return entries.length ? Object.fromEntries(entries) : undefined;
}

function assetReference(value: unknown): Campaign['asset'] {
    if (value === undefined) return undefined;
    const {assetId, revision} = checkedObject(value, ['assetId', 'revision'], campaignError, 'asset');
    const id = text(assetId, 'asset.assetId', 'Mã tài nguyên', campaignError);
    if (!uuidPattern.test(id)) campaignError('asset.assetId', 'Mã tài nguyên phải là UUID hợp lệ.');
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || revision > maxAssetRevision) {
        campaignError('asset.revision', 'Phiên bản tài nguyên phải là số nguyên từ 1 đến 2147483647.');
    }
    return {assetId: id.toLowerCase(), revision};
}

function finiteNumber(value: unknown, field: string, label: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) campaignError(field, `${label} phải là số hữu hạn.`);
    return value;
}

function zoom(value: unknown, field: 'minZoom' | 'maxZoom', label: string): number | undefined {
    if (value === undefined) return undefined;
    const result = finiteNumber(value, field, label);
    if (result < 0) campaignError(field, `${label} phải lớn hơn hoặc bằng 0.`);
    return result;
}

export function validateCampaign(input: unknown): Campaign {
    const value = checkedObject(input, [
        'name', 'descriptions', 'kind', 'startsAt', 'endsAt', 'placeIds', 'channels', 'priority',
        'sponsored', 'ctaUrl', 'asset', 'minZoom', 'maxZoom', 'enabled'
    ], campaignError);
    const startsAt = timestamp(value.startsAt, 'startsAt', 'Thời điểm bắt đầu');
    const endsAt = timestamp(value.endsAt, 'endsAt', 'Thời điểm kết thúc');
    if (endsAt <= startsAt) campaignError('endsAt', 'Thời điểm kết thúc phải sau thời điểm bắt đầu.');
    if (!Array.isArray(value.channels) || value.channels.length === 0) {
        campaignError('channels', 'Hãy chọn ít nhất một kênh hiển thị.');
    }
    const channels = [...new Set(Array.from(value.channels, channel =>
        member(channel, campaignChannels, 'channels', 'Kênh hiển thị không hợp lệ.')))];
    const localized = descriptions(value.descriptions);
    const ctaUrl = actionUrl(value.ctaUrl, 'ctaUrl', 'Liên kết hành động', campaignError);
    const asset = assetReference(value.asset);
    const minZoom = zoom(value.minZoom, 'minZoom', 'Mức thu phóng tối thiểu');
    const maxZoom = zoom(value.maxZoom, 'maxZoom', 'Mức thu phóng tối đa');
    if (minZoom !== undefined && maxZoom !== undefined && maxZoom < minZoom) {
        campaignError('maxZoom', 'Mức thu phóng tối đa phải lớn hơn hoặc bằng mức tối thiểu.');
    }
    return {
        name: text(value.name, 'name', 'Tên chiến dịch', campaignError),
        kind: member(value.kind, campaignKinds, 'kind', 'Loại chiến dịch không hợp lệ.'),
        startsAt, endsAt,
        placeIds: placeIds(value.placeIds, campaignError, true),
        channels,
        priority: finiteNumber(value.priority, 'priority', 'Độ ưu tiên'),
        sponsored: flag(value.sponsored, 'sponsored', 'Trạng thái tài trợ', campaignError),
        enabled: flag(value.enabled, 'enabled', 'Trạng thái chiến dịch', campaignError),
        ...(localized ? {descriptions: localized} : {}),
        ...(ctaUrl ? {ctaUrl} : {}),
        ...(asset ? {asset} : {}),
        ...(minZoom !== undefined ? {minZoom} : {}),
        ...(maxZoom !== undefined ? {maxZoom} : {})
    };
}

function lexical(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The window is [startsAt, endsAt). Sort by descending priority, then ascending stable ID.
 * Drafts without IDs use their start time and name, with input order retained for exact ties.
 */
export function activeCampaigns<T extends Campaign & {id?: string}>(
    list: readonly T[], channel: CampaignChannel, now: Date | number | string
): T[] {
    const time = now instanceof Date ? now.getTime() : typeof now === 'string' ? isoMilliseconds(now) : now;
    if (!Number.isFinite(time)) return [];
    return list.filter(campaign => campaign.enabled && campaign.channels.includes(channel) &&
        Date.parse(campaign.startsAt) <= time && time < Date.parse(campaign.endsAt))
        .sort((left, right) => right.priority - left.priority ||
            lexical(left.id ?? '', right.id ?? '') ||
            lexical(left.startsAt, right.startsAt) ||
            lexical(left.name, right.name));
}
