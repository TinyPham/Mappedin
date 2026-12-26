import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as permissions from '../src/admin/account/permissions.js';
import * as locationAdapter from '../src/admin/locations/locationAdapter.js';
import * as portalRoutes from '../src/admin/portalRoutes.js';
import * as placeInventoryView from '../src/admin/places/placeInventoryView.js';

const source = readFileSync(new URL('../main/main-function/admin.ts', import.meta.url), 'utf8');
const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;

function createPortal(search = '') {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      type: id === 'admin-login-password' ? 'password' : '',
      attributes: new Map(id === 'hide-icon' ? [['hidden', '']] : []),
      handlers: new Map(),
      dataset: {},
      querySelectorAll() { return []; },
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
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [] },
    Headers, URL, URLSearchParams,
    exports: {},
    require: path => ({
      '../../src/admin/mapLegend.js': {setupLegendEditor: () => ({reset(){}})},
      '../../src/admin/mapShortcuts.js': {setupShortcutEditor: () => ({reset(){},refreshDevices(){}})},
      '../../src/admin/account/permissions.js': permissions,
      '../../src/admin/account/accountView.js': {createAccountManager: () => ({invalidate() {}, open() {}})},
      '../../src/admin/account/scopedControls.js': {createScopedControls: () => ({refresh() {}})},
      '../../src/admin/sidebarResize.js': {bindPortalSidebarResize() {}},
      '../../src/admin/dashboard/dashboardView.js': {createDashboardView: () => ({invalidate() {}, open() {}})},
      '../../src/admin/locations/locationAdapter.js': locationAdapter,
      '../../src/admin/portalRoutes.js': portalRoutes,
      '../../src/admin/places/placeInventoryView.js': { ...placeInventoryView,
        // These interaction tests do not exercise the separately browser-tested inventory.
        createPlaceInventoryView: () => ({invalidate() {}, setCategories() {}, load() {}})
      },
      '../../src/admin/releases/releasesView.js': {
        // Releases have their own browser coverage, like the inventory above.
        createReleasesView: () => ({invalidate() {}, load() {}})
      },
      '../../src/admin/floors/floorPlanningView.js': {
        createFloorPlanningView: () => ({invalidate() {}, open() {}, isApplying: () => false})
      },
      '../../src/admin/categories/categoryPlanningView.js': {
        createCategoryPlanningView: () => ({invalidate() {}, open() {}, isApplying: () => false})
      },
      '../../src/admin/assets/assetLibraryView.js': {
        createAssetLibraryView: () => ({invalidate() {}, open() {}, isApplying: () => false})
      },
      '../../src/admin/models/modelCatalogView.js': {
        createModelCatalogView: () => ({invalidate() {}})
      },
      '../../src/admin/models/modelTemplatesView.js': {
        createModelTemplatesView: () => ({invalidate() {}, open() {}})
      },
      '../../src/admin/models/modelAssetsView.js': {
        createModelAssetsView: () => ({invalidate() {}, open() {}})
      },
      '../../src/admin/models/modelFileCheckView.js': {
        createModelFileCheckView: () => ({invalidate() {}})
      },
      '../../src/admin/runtime/runtimeConfigView.js': {
        createRuntimeConfigView: () => ({invalidate() {}, open() {}})
      },
      '../../src/admin/stagingWorkflowView.js': {
        createStagingWorkflowView: () => ({invalidate() {}, open() {}, isApplying: () => false})
      },
      '../../src/admin/portalV3/portalView.js': {
        createPortalV3View: () => ({invalidate() {}, open() {}})
      }
    })[path],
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
