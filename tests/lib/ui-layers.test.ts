import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LAYERS } from '../../src/server/layer-specs.ts';
import { DATA_CATEGORIES } from '../../src/core/types.ts';
import { LAYER_BY_ID, LAYER_IDS, RAIL_GROUPS, UI_LAYERS, defaultEnabled, isLayerId, layerForCategory } from '../../src/lib/ui-layers.ts';

describe('the layer catalogue agrees with the server', () => {
  it('names exactly the layers the server serves', () => {
    assert.deepEqual([...LAYER_IDS].sort(), Object.keys(LAYERS).sort());
    assert.deepEqual(UI_LAYERS.map((l) => l.id).sort(), [...LAYER_IDS].sort());
  });

  for (const ui of UI_LAYERS) {
    it(`${ui.id}: limits, categories and cadence match the server layer spec`, () => {
      const spec = LAYERS[ui.id];
      assert.ok(spec, 'server spec exists');
      assert.equal(ui.needsArea, spec.requireBbox === true, 'needsArea');
      assert.equal(ui.maxSpanDeg, spec.maxBboxSpanDeg ?? null, 'maxSpanDeg');
      assert.equal(ui.pollSec, spec.pushEverySec, 'pollSec');
      assert.deepEqual([...ui.categories], [...spec.categories], 'categories');
    });
  }

  it('gives every layer one rail group, and every rail group only real layers', () => {
    const seen = new Map<string, string>();
    for (const g of RAIL_GROUPS) {
      for (const id of g.layers) {
        assert.ok(isLayerId(id), `${id} is a layer`);
        assert.equal(seen.has(id), false, `${id} is listed twice`);
        seen.set(id, g.id);
        assert.equal(LAYER_BY_ID[id].group, g.id, `${id} points back to its group`);
      }
    }
    for (const id of LAYER_IDS) assert.ok(seen.has(id), `${id} has a rail group`);
  });

  it('activates the space and air quality layers cleanly in their rail groups', () => {
    const space = RAIL_GROUPS.find((g) => g.id === 'space');
    assert.ok(space);
    assert.deepEqual([...space.layers], ['satellites', 'launches']);
    const weather = RAIL_GROUPS.find((g) => g.id === 'weather');
    assert.ok(weather);
    assert.deepEqual([...weather.layers], ['weather', 'airquality']);
    assert.ok(RAIL_GROUPS.find((g) => g.id === 'saved'), 'saved and alerts has a group');
  });

  it('only claims map presence for layers whose records can have a position', () => {
    for (const id of ['news', 'outbreaks', 'cyber', 'economy'] as const) assert.equal(LAYER_BY_ID[id].showsOnMap, false, id);
    for (const id of ['cameras', 'flights', 'vessels', 'earthquakes', 'fires', 'weather', 'airquality', 'satellites', 'launches', 'infrastructure', 'events'] as const) {
      assert.equal(LAYER_BY_ID[id].showsOnMap, true, id);
    }
  });

  it('keeps moving or latest-state layers out of timeline filtering', () => {
    for (const id of ['cameras', 'flights', 'vessels', 'weather', 'airquality', 'satellites'] as const) assert.equal(LAYER_BY_ID[id].timeKind, 'live', id);
    assert.equal(LAYER_BY_ID.launches.timeKind, 'reference');
  });

  it('has a legend for every layer that draws on the map', () => {
    for (const l of UI_LAYERS) if (l.showsOnMap) assert.ok(l.legend.length > 0, `${l.id} has a legend`);
  });

  it('starts with cameras, events and earthquakes switched on and nothing that needs a map area', () => {
    const on = defaultEnabled();
    assert.equal(on.cameras, true);
    assert.equal(on.earthquakes, true);
    for (const l of UI_LAYERS) if (l.needsArea) assert.equal(on[l.id], false, `${l.id} starts off`);
  });

  it('maps categories back to layers', () => {
    assert.equal(layerForCategory('aircraft'), 'flights');
    assert.equal(layerForCategory('natural_event'), 'events');
    assert.equal(layerForCategory('warning'), 'events');
    assert.equal(layerForCategory('satellite'), 'satellites');
    assert.equal(layerForCategory('launch'), 'launches');
    assert.equal(layerForCategory('air_quality'), 'airquality');
    assert.equal(layerForCategory('market'), null);
    for (const c of DATA_CATEGORIES) {
      const id = layerForCategory(c);
      if (id) assert.ok(LAYER_BY_ID[id].categories.includes(c));
    }
  });
});
