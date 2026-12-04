import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import {
    BoxGeometry,
    Mesh,
    MeshBasicMaterial,
    Object3D,
    PerspectiveCamera,
    Scene
} from 'three';
import { PointerJointDragControls } from '../../src/utils/JointDragControls.js';
import { SceneManager } from '../../src/renderer/SceneManager.js';

// i18n.js instantiates a singleton that reads localStorage on import.
globalThis.localStorage ??= { getItem: () => null, setItem() {} };
const { translations } = await import('../../src/utils/i18n.js');

function createFixture() {
    const { document, window } = parseHTML('<html><body></body></html>');
    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200
    });

    const camera = new PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 0, 3);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    const root = new Object3D();
    const jointObject = new Object3D();
    jointObject.name = 'shoulder';
    jointObject.isURDFJoint = true;
    const linkObject = new Object3D();
    linkObject.name = 'arm';
    linkObject.isURDFLink = true;
    linkObject.type = 'URDFLink';
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
    linkObject.add(mesh);
    jointObject.add(linkObject);
    root.add(jointObject);
    root.updateMatrixWorld(true);

    const joint = {
        name: 'shoulder',
        type: 'revolute',
        limits: { lower: -1, upper: 1 },
        currentValue: 0,
        threeObject: jointObject
    };
    const model = {
        threeObject: root,
        userData: {},
        joints: new Map([['shoulder', joint]]),
        links: new Map([['arm', { name: 'arm', threeObject: linkObject }]])
    };

    return { document, window, canvas, camera, scene: new Scene(), model };
}

function mouseEvent(window, type, x = 100, y = 100, button = 0) {
    const event = new window.Event(type, { bubbles: true });
    Object.defineProperties(event, {
        button: { value: button },
        clientX: { value: x },
        clientY: { value: y }
    });
    return event;
}

test('disabling viewport joint dragging stops picking, hover and active drags', () => {
    const { window, canvas, camera, scene, model } = createFixture();
    const controls = new PointerJointDragControls(scene, camera, canvas, model);

    let dragStarts = 0;
    let dragEnds = 0;
    let unhovers = 0;
    controls.onDragStart = () => { dragStarts++; };
    controls.onDragEnd = () => { dragEnds++; };
    controls.onUnhover = () => { unhovers++; };

    // Enabled: pressing on the model grabs its parent joint.
    canvas.dispatchEvent(mouseEvent(window, 'mousedown'));
    assert.equal(dragStarts, 1);
    assert.equal(controls.manipulating?.name, 'shoulder');
    canvas.dispatchEvent(mouseEvent(window, 'mouseup'));
    assert.equal(dragEnds, 1);
    assert.equal(controls.manipulating, null);

    // Turning the feature off clears the hover highlight and ignores input.
    controls.setEnabled(false);
    assert.equal(controls.enabled, false);
    assert.equal(controls.hovered, null);
    assert.equal(unhovers, 1);

    canvas.dispatchEvent(mouseEvent(window, 'mousedown'));
    canvas.dispatchEvent(mouseEvent(window, 'mousemove', 120, 120));
    canvas.dispatchEvent(mouseEvent(window, 'mouseup'));
    assert.equal(dragStarts, 1, 'disabled controls must not start a drag');
    assert.equal(dragEnds, 1, 'disabled controls must not end or commit a drag');
    assert.equal(controls.manipulating, null);

    // Re-enabling restores dragging, and disabling mid-drag ends it safely.
    controls.setEnabled(true);
    canvas.dispatchEvent(mouseEvent(window, 'mousedown'));
    assert.equal(dragStarts, 2);
    assert.equal(controls.manipulating?.name, 'shoulder');
    controls.setEnabled(false);
    assert.equal(dragEnds, 2);
    assert.equal(controls.manipulating, null);

    controls.dispose();
});

test('simulation suspension keeps the toolbar preference after it ends', () => {
    const calls = [];
    const manager = Object.assign(Object.create(SceneManager.prototype), {
        jointDragEnabled: true,
        jointDragSuspended: false,
        dragControls: {
            setEnabled(value) {
                calls.push(value);
            }
        }
    });

    manager.setJointDragEnabled(false);
    assert.deepEqual(calls, [false]);

    manager.setJointDragSuspended(true);
    manager.setJointDragSuspended(false);
    assert.deepEqual(calls, [false, false, false]);

    manager.setJointDragEnabled(true);
    assert.equal(calls.at(-1), true);

    manager.setJointDragSuspended(true);
    assert.equal(calls.at(-1), false);
    manager.setJointDragEnabled(false);
    manager.setJointDragSuspended(false);
    assert.equal(calls.at(-1), false);
});

test('new drag controls inherit the toolbar state', () => {
    const { canvas, camera, scene, model } = createFixture();
    const manager = Object.assign(Object.create(SceneManager.prototype), {
        scene,
        camera,
        canvas,
        ignoreLimits: false,
        controls: { enabled: true },
        highlightManager: { highlightLink() {}, unhighlightLink() {} },
        axesManager: { showOnlyJointAxis() {}, restoreAllJointAxes() {} },
        updateEnvironment() {},
        jointDragEnabled: false,
        jointDragSuspended: false
    });

    manager.initDragControls(model);
    assert.equal(manager.dragControls.enabled, false);

    manager.setJointDragEnabled(true);
    assert.equal(manager.dragControls.enabled, true);

    manager.dragControls.dispose();
});

test('toolbar button and translations are wired to the drag toggle', () => {
    const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
    assert.match(html, /id="toggle-joint-drag-btn"[^>]*data-checked="true"/);
    assert.match(html, /id="toggle-joint-drag-btn"[\s\S]*?data-i18n="jointDrag"/);
    assert.match(html, /id="joint-drag-help"/);
    assert.equal(translations['zh-CN'].jointDrag, '拖动关节');
    assert.equal(translations['en-US'].jointDrag, 'Joint Drag');
});
