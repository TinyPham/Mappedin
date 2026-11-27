const campaignNames = {
    featured: 'Nổi bật',
    sale: 'Khuyến mãi',
    new: 'Mới',
    event: 'Sự kiện',
};

/**
 * @typedef {object} CampaignBadge
 * @property {string} id
 * @property {string} name
 * @property {keyof typeof campaignNames} kind
 * @property {number} priority
 * @property {boolean} sponsored
 * @property {string} [ctaUrl]
 * @property {string} [imageUrl]
 * @property {number} [minZoom]
 * @property {number} [maxZoom]
 */

/** @param {string} [value] */
function campaignUrl(value) {
    if (typeof value !== 'string' || /[\s\u0000-\u001f\u007f\\]/u.test(value)) return;
    if (value.startsWith('/') && !value.startsWith('//')) return value;
    const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
    if (!authority || authority.includes('@')) return;
    try {
        const url = new URL(value);
        if (url.hostname) return url.href;
    } catch {
        return;
    }
}

/**
 * Replaces the contents of the campaign host and returns the same element.
 * @template {HTMLElement} T
 * @param {T} container
 * @param {{ badges?: readonly CampaignBadge[], activeRoute?: boolean | object | null, zoom?: number, channel?: string }} [options]
 * @returns {T}
 */
export function renderCampaignDisplay(container, { badges = [], activeRoute, zoom, channel } = {}) {
    const visible = activeRoute ? [] : badges.filter(({ kind, minZoom, maxZoom }) => {
        if (!Object.prototype.hasOwnProperty.call(campaignNames, kind)) return false;
        if (minZoom == null && maxZoom == null) return true;
        return typeof zoom === 'number' && Number.isFinite(zoom)
            && zoom >= (minZoom ?? -Infinity) && zoom <= (maxZoom ?? Infinity);
    });

    if (!visible.length) {
        container.replaceChildren();
        return container;
    }

    /** @param {number} value */
    const priority = value => Number.isFinite(value) ? value : 0;
    visible.sort((a, b) => priority(b.priority) - priority(a.priority) || (a.id < b.id ? -1 : Number(a.id > b.id)));

    const doc = container.ownerDocument;
    const list = doc.createElement('ul');
    list.className = 'campaign-display';
    list.setAttribute('aria-label', 'Thông tin nổi bật và ưu đãi');
    list.setAttribute('lang', 'vi');
    if (channel) list.dataset.channel = channel;

    for (const badge of visible) {
        const row = doc.createElement('li');
        row.className = 'campaign-display__item';
        row.dataset.campaignId = badge.id;
        row.dataset.kind = badge.kind;

        const imageUrl = campaignUrl(badge.imageUrl);
        if (imageUrl) {
            const image = doc.createElement('img');
            image.className = 'campaign-display__image';
            image.setAttribute('src', imageUrl);
            image.setAttribute('alt', '');
            image.setAttribute('loading', 'lazy');
            row.append(image);
        }

        const kind = doc.createElement('span');
        kind.className = 'campaign-display__kind';
        kind.textContent = campaignNames[badge.kind];
        const name = doc.createElement('span');
        name.className = 'campaign-display__name';
        name.textContent = badge.name;
        row.append(kind, name);

        if (badge.sponsored) {
            const sponsor = doc.createElement('span');
            sponsor.className = 'campaign-display__sponsor';
            sponsor.textContent = 'Được tài trợ';
            row.append(sponsor);
        }

        const ctaUrl = campaignUrl(badge.ctaUrl);
        if (ctaUrl) {
            const link = doc.createElement('a');
            link.className = 'campaign-display__link';
            link.setAttribute('href', ctaUrl);
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            link.setAttribute('aria-label', `Xem chi tiết về ${badge.name}`);
            link.textContent = 'Xem chi tiết';
            row.append(link);
        }

        list.append(row);
    }

    container.replaceChildren(list);
    return container;
}
