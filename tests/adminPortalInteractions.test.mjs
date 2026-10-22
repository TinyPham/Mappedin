import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../main/main-function/admin.ts', import.meta.url), 'utf8');
const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;

function createPortal(search = '') {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      type: id === 'admin-login-password' ? 'password' : '',
      attributes: new Map(id === 'hide-icon' ? [['hidden', '']] : []),
      handlers: new Map(),
      addEventListener(name, handler) { this.handlers.set(name, handler); },
      setAttribute(name, value) { this.attributes.set(name, value); },
      toggleAttribute(name, force) {
        if (force) this.attributes.set(name, ''); else this.attributes.delete(name);
      },
      querySelector(selector) { return element(selector.includes('"show"') ? 'show-icon' : 'hide-icon'); }
    });
    return elements.get(id);
  }
  const context = vm.createContext({
    window: { location: { hostname: 'localhost', origin: 'http://localhost:3000', search }, addEventListener() {} },
    document: { getElementById: element, querySelectorAll: () => [] },
    Headers, URL, URLSearchParams,
    // Keep session loading pending; these tests exercise synchronous UI interactions.
    fetch: () => new Promise(() => {})
  });
  vm.runInContext(script, context);
  return { element, context };
}

test('password toggle switches the input, eye SVG visibility and accessible state together', () => {
  const { element } = createPortal();
  const button = element('admin-login-password-toggle');
  button.handlers.get('click')();
  assert.equal(element('admin-login-password').type, 'text');
  assert.equal(element('show-icon').attributes.has('hidden'), true);
  assert.equal(element('hide-icon').attributes.has('hidden'), false);
  assert.equal(button.attributes.get('aria-pressed'), 'true');
  button.handlers.get('click')();
  assert.equal(element('admin-login-password').type, 'password');
  assert.equal(element('show-icon').attributes.has('hidden'), false);
  assert.equal(element('hide-icon').attributes.has('hidden'), true);
  assert.equal(button.attributes.get('aria-pressed'), 'false');
});

test('login only continues to the same-origin map editor and retains its state', () => {
  for (const [next, expected] of [
    ['/admin/map?floor=3&location=A1#view', '/admin/map?floor=3&location=A1#view'],
    ['https://other.example/admin/map', null],
    ['//other.example/admin/map', null],
    ['/admin/map-evil', null],
    ['/admin/kiosks', null]
  ]) {
    const { context } = createPortal(`?next=${encodeURIComponent(next)}`);
    assert.equal(vm.runInContext('getRequestedAdminNextPath()', context), expected);
  }
});
