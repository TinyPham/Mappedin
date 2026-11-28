import type { Campaign } from './commerce';
import { conflict, PortalError, type Channel, type Revision } from './model';

export type StoreRights = ReadonlyMap<string, ReadonlySet<string>>;
export type CampaignAction = 'submit' | 'publish';
export type ReviewAction = 'approve' | 'reject';
type CampaignStatus = 'pending' | 'published' | 'rejected';
export type StoreCampaignState = {
    revision: number;
    status: CampaignStatus;
    value: Campaign;
    published: { revision: number; value: Campaign } | null;
};

export function canAccessStoreWorkspace(method: string, path: string): boolean {
    const route = path.split('?')[0].toLowerCase().replace(/\/+$/, '');
    if (method === 'GET' || method === 'HEAD') {
        return route === '/api/init-data' || /^\/api\/admin\/v3\/store-workspace(?:\/places\/[0-9a-f-]{36})?$/.test(route);
    }
    return method === 'POST' && /^\/api\/admin\/v3\/store-workspace\/(?:places\/[0-9a-f-]{36}|campaigns)$/.test(route);
}

export function assertStoreTargets(rights: StoreRights, targets: readonly string[], action?: string): void {
    if (!targets.length || !targets.every(id => action ? rights.get(id)?.has(action) : rights.has(id))) {
        throw new PortalError(403, 'STORE_SCOPE_REQUIRED', 'Tài khoản chưa được cấp quyền cho tất cả cửa hàng trong thao tác này.');
    }
}

export function campaignTargets(state: StoreCampaignState): string[] {
    return [...new Set([...state.value.placeIds, ...state.published?.value.placeIds ?? []])];
}

export function nextStoreCampaign(current: StoreCampaignState | null, action: CampaignAction, value: Campaign): StoreCampaignState;
export function nextStoreCampaign(current: StoreCampaignState | null, action: ReviewAction): StoreCampaignState;
export function nextStoreCampaign(current: StoreCampaignState | null, action: CampaignAction | ReviewAction, value?: Campaign): StoreCampaignState {
    const revision = (current?.revision ?? 0) + 1;
    if (action === 'approve' || action === 'reject') {
        if (current?.status !== 'pending') return conflict('REVIEW_CHANGED', 'Ưu đãi này không còn chờ duyệt.');
        return { revision, value: current.value, status: action === 'approve' ? 'published' : 'rejected',
            published: action === 'approve' ? { revision, value: current.value } : current.published };
    }
    if (!value) throw new Error('A campaign is required.');
    return { revision, value, status: action === 'publish' ? 'published' : 'pending',
        published: action === 'publish' ? { revision, value } : current?.published ?? null };
}

export function projectStoreCampaigns(existing: Revision<Campaign>[], delegated: Revision<Campaign>[], eligible: ReadonlySet<string>, channel: Channel): Revision<Campaign>[] {
    const occupied = new Set(existing.map(item => item.id));
    return [...existing, ...delegated.filter(({id, value}) => !occupied.has(id) && value.enabled && value.channels.includes(channel)
        && value.placeIds.length > 0 && value.placeIds.every(placeId => eligible.has(placeId)))];
}
