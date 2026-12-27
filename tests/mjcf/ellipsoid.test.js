/** MJCF ellipsoid geoms: they were parsed but never drawn. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';
import * as THREE from 'three';
import { MJCFAdapter } from '../../src/adapters/MJCFAdapter.js';

globalThis.DOMParser = DOMParser;

async function drawnBox(geom) {
    const model = await MJCFAdapter.parse(
        `<mujoco><worldbody><body name="body">${geom}</body></worldbody></mujoco>`
    );
    model.threeObject.updateMatrixWorld(true);
    const visual = model.getLink('body').visuals[0];
    assert.ok(visual.threeObject, 'the ellipsoid should be drawn');
    const box = new THREE.Box3().setFromObject(visual.threeObject);
    return [box.getCenter(new THREE.Vector3()).toArray(), box.getSize(new THREE.Vector3()).toArray()];
}

function close(actual, expected) {
    actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-3, `${actual} != ${expected}`));
}

test('ellipsoid size is three half axes', async () => {
    const [center, size] = await drawnBox('<geom type="ellipsoid" pos="0 0 0.5" size="0.1 0.2 0.3"/>');
    close(center, [0, 0, 0.5]);
    close(size, [0.2, 0.4, 0.6]);
});

test('ellipsoid with fromto reaches from one point to the other', async () => {
    const [center, size] = await drawnBox('<geom type="ellipsoid" size="0.1" fromto="0 0 0 1 0 0"/>');
    close(center, [0.5, 0, 0]);
    close(size, [1, 0.2, 0.2]);
});
