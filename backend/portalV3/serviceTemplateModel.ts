import { conflict, invalid, object, text } from './model';
import { validateService, type Service } from './services';

export const MAX_SERVICE_TEMPLATE_REVISION = 2_147_483_647;
export const DEFAULT_SERVICE_TEMPLATE_PAGE = 20;
export const MAX_SERVICE_TEMPLATE_PAGE = 50;
export const MAX_SERVICE_TEMPLATE_OFFSET = 1_000_000;

export type ServiceTemplateInput = { label: string; capacityUnit?: string; value: Service };
export type ServiceTemplate = ServiceTemplateInput & {
    id: string;
    revision: number;
    updatedAt: string;
    updatedBy: string;
};

export function validateServiceTemplate(input: unknown): ServiceTemplateInput {
    const raw = object(input, ['label', 'capacityUnit', 'value']);
    const label = text(raw.label, 120);
    const capacityUnit = raw.capacityUnit === undefined ? undefined : text(raw.capacityUnit, 80);
    const value = validateService(raw.value);
    text(value.kind, 48);
    if (value.placeIds.length || value.resources.some(resource =>
        resource.floorId !== undefined || resource.externalRef !== undefined)) {
        invalid('Mẫu dùng chung không được gắn địa điểm, tầng hoặc mã nhà cung cấp.');
    }
    const template = { label, ...(capacityUnit !== undefined && { capacityUnit }), value: { ...value, active: false } };
    if (Buffer.byteLength(JSON.stringify(template), 'utf8') > 32_768) invalid('Nội dung mẫu vượt quá 32 KiB.');
    return template;
}

export function assertServiceTemplateRevision(template: ServiceTemplate, expectedRevision: number): void {
    if (template.revision !== expectedRevision) {
        conflict('SERVICE_TEMPLATE_STALE', 'Mẫu đã thay đổi. Tải lại phiên bản mới nhất trước khi tiếp tục.');
    }
}
