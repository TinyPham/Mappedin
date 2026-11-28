import assert from 'node:assert/strict';
import test from 'node:test';
import { renderCampaignDisplay } from '../src/portalV3/campaignDisplay.js';

class Element {
    constructor(tagName, ownerDocument) {
        this.tagName = tagName;
        this.ownerDocument = ownerDocument;
        this.children = [];
        this.attributes = new Map();
        this.dataset = {};
        this.textContent = '';
    }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
}

function host() {
    const document = { createElement: tag => new Element(tag, document) };
    return document.createElement('div');
}

function descendants(node) {
    return [node, ...node.children.flatMap(descendants)];
}

const badge = (id, extra = {}) => ({ id, name: 'Cà phê Sân Bay', kind: 'featured', priority: 0, sponsored: false, ...extra });
const ids = container => descendants(container).filter(node => node.tagName === 'li').map(node => node.dataset.campaignId);

test('renders an accessible Vietnamese list for all supported campaign kinds', () => {
    const container = host();
    const badges = [badge('featured'), badge('sale', { kind: 'sale', sponsored: true }),
        badge('new', { kind: 'new' }), badge('event', { kind: 'event' }), badge('unknown', { kind: 'toString' })];
    assert.equal(renderCampaignDisplay(container, { badges, channel: 'kiosk' }), container);
    const [list] = container.children;
    assert.equal(list.tagName, 'ul');
    assert.equal(list.getAttribute('aria-label'), 'Thông tin nổi bật và ưu đãi');
    assert.equal(list.dataset.channel, 'kiosk');
    const labels = descendants(container).map(node => node.textContent);
    for (const label of ['Nổi bật', 'Khuyến mãi', 'Mới', 'Sự kiện', 'Được tài trợ', 'Cà phê Sân Bay']) {
        assert.ok(labels.includes(label), label);
    }
    assert.equal(labels.filter(label => label === 'Được tài trợ').length, 1);
    assert.deepEqual(ids(container), ['event', 'featured', 'new', 'sale']);
});

test('suppresses campaigns during navigation and clears stale content when rerendered', () => {
    const container = host();
    const badges = [badge('one'), badge('two', { sponsored: true })];
    renderCampaignDisplay(container, { badges });
    assert.deepEqual(ids(container), ['one', 'two']);
    renderCampaignDisplay(container, { badges, activeRoute: { id: 'current' } });
    assert.deepEqual(container.children, []);
    renderCampaignDisplay(container, { badges, activeRoute: false });
    assert.deepEqual(ids(container), ['one', 'two']);
    renderCampaignDisplay(container, { badges: [] });
    assert.deepEqual(container.children, []);
});

test('applies inclusive zoom bounds and sorts by descending priority then ID', () => {
    const container = host();
    const badges = Object.freeze([badge('z-min', { minZoom: 12, priority: 10 }),
        badge('a-max', { maxZoom: 12, priority: 10 }), badge('b-unbounded', { priority: 20 }),
        badge('outside', { minZoom: 13 }), badge('inverted', { minZoom: 13, maxZoom: 11 })]);
    renderCampaignDisplay(container, { badges, zoom: 12 });
    assert.deepEqual(ids(container), ['b-unbounded', 'a-max', 'z-min']);
    renderCampaignDisplay(container, { badges });
    assert.deepEqual(ids(container), ['b-unbounded']);
    assert.equal(badges[0].id, 'z-min');
});

test('renders partner copy as text and allows HTTP, HTTPS and site-root campaign URLs', () => {
    const container = host();
    const name = '<img src=x onerror=alert(1)>';
    renderCampaignDisplay(container, { badges: [badge('safe', { name, ctaUrl: 'https://example.test/menu', imageUrl: '/assets/ca-phe.webp' })] });
    const nodes = descendants(container);
    assert.ok(nodes.some(node => node.textContent === name));
    const links = nodes.filter(node => node.tagName === 'a');
    assert.equal(links.length, 1);
    const [link] = links;
    assert.equal(link.textContent, 'Xem chi tiết');
    assert.equal(link.getAttribute('aria-label'), `Xem chi tiết về ${name}`);
    assert.equal(link.getAttribute('href'), 'https://example.test/menu');
    assert.equal(link.getAttribute('target'), '_blank');
    assert.match(link.getAttribute('rel'), /\bnoopener\b/);
    const images = nodes.filter(node => node.tagName === 'img');
    assert.equal(images.length, 1);
    assert.equal(images[0].getAttribute('src'), '/assets/ca-phe.webp');
    assert.equal(images[0].getAttribute('alt'), '');
    assert.equal(images[0].getAttribute('loading'), 'lazy');
    renderCampaignDisplay(container, { badges: [badge('http', { ctaUrl: 'http://example.test/menu' })] });
    const httpLink = descendants(container).find(node => node.tagName === 'a');
    assert.equal(httpLink?.getAttribute('href'), 'http://example.test/menu');
});

test('omits unsafe campaign links and images while keeping their text', () => {
    const container = host();
    const urls = ['javascript:alert(1)', 'data:text/html,<h1>Hi</h1>', '//example.test/a',
        '/\\example.test/a', 'https://user@example.test/a', 'https://example.test/\na', 'https://@example.test/a', 'https:///example.test/a'];
    renderCampaignDisplay(container, { badges: urls.map((url, index) => badge(String(index), { ctaUrl: url, imageUrl: url })) });
    assert.equal(ids(container).length, urls.length);
    assert.ok(descendants(container).every(node => !['a', 'img'].includes(node.tagName)));
});
