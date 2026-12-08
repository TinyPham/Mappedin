export type KioskOriginType = 'mappedinObject' | 'coordinate';

export const DEFAULT_KIOSK_IDLE_RESET_SECONDS = 120;
export const MAX_KIOSK_IDLE_RESET_SECONDS = 86_400;

export type KioskUpsertInput = {
    kioskId: string;
    displayName: string;
    description: string | null;
    originType: KioskOriginType;
    originMappedinId: string | null;
    floorId: string | null;
    latitude: number | null;
    longitude: number | null;
    heading: number | null;
    defaultZoom: number | null;
    idleResetSeconds?: number;
    isActive: boolean;
};

export type KioskConfig = KioskUpsertInput & {
    idleResetSeconds: number;
    createdAt: Date;
    updatedAt: Date;
    updatedBy: string | null;
};

export type PublicKioskConfig = Pick<KioskConfig,
    | 'kioskId'
    | 'displayName'
    | 'description'
    | 'originType'
    | 'originMappedinId'
    | 'floorId'
    | 'latitude'
    | 'longitude'
    | 'heading'
    | 'defaultZoom'
    | 'idleResetSeconds'
    | 'isActive'
>;
