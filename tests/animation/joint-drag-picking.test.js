import test from 'node:test';
import assert from 'node:assert/strict';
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

function createFixture() {
    const { document, window } = parseHTML('<html><body></body></html>');
    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200
    });

    const camera = new PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 0, 4);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);

    // Robot link geometry sits on the left.
    const robotMesh = new Mesh(new BoxGeometry(0.4, 0.4, 0.4), new MeshBasicMaterial());
    robotMesh.position.set(-1, 0, 0);

    // A hidden viewer helper (like a large joint-axis arrow) sits on the right.
    // Three's raycaster ignores visibility, so it must be filtered explicitly.
    const helperRoot = new Object3D();
    helperRoot.userData.isVisualization = true;
    helperRoot.visible = false;
    const helperMesh = new Mesh(new BoxGeometry(0.6, 0.6, 0.6), new MeshBasicMaterial());
    helperMesh.position.set(1, 0, 0);
    helperRoot.add(helperMesh);

    const jointObject = new Object3D();
    jointObject.name = 'shoulder';
    jointObject.isURDFJoint = true;
    const linkObject = new Object3D();
    linkObject.name = 'arm';
    linkObject.isURDFLink = true;
    linkObject.type = 'URDFLink';
    linkObject.add(robotMesh);
    linkObject.add(helperRoot);
    jointObject.add(linkObject);

    const root = new Object3D();
    root.add(jointObject);
    root.updateMatrixWorld(true);

    const joint = {
        name: 'shoulder',
        type: 'revolute',
        threeObject: jointObject,
        currentValue: 0,
        limits: { lower: -1, upper: 1 }
    };
    const model = {
        threeObject: root,
        userData: {},
        joints: new Map([['shoulder', joint]]),
        links: new Map([['arm', { name: 'arm', threeObject: linkObject }]])
    };

    return { document, window, canvas, camera, scene: new Scene(), model, robotMesh, helperMesh };
}

function screenOf(camera, object) {
    const world = object.position.clone();
    object.parent.localToWorld(world);
    const ndc = world.project(camera);
    return [100 + ndc.x * 100, 100 - ndc.y * 100];
}

function mouseEvent(window, type, x, y) {
    const event = new window.Event(type, { bubbles: true });
    Object.defineProperties(event, {
        button: { value: 0 },
        clientX: { value: x },
        clientY: { value: y }
    });
    return event;
}

test('hidden axis helper meshes are not pickable in empty space', () => {
    const { window, canvas, camera, scene, model, robotMesh, helperMesh } = createFixture();
    const controls = new PointerJointDragControls(scene, camera, canvas, model);

    let dragStarts = 0;
    controls.onDragStart = () => { dragStarts++; };

    const [helperX, helperY] = screenOf(camera, helperMesh);
    canvas.dispatchEvent(mouseEvent(window, 'mousemove', helperX, helperY));
    assert.equal(controls.hovered, null, 'helper arrow must not be hovered');

    canvas.dispatchEvent(mouseEvent(window, 'mousedown', helperX, helperY));
    assert.equal(dragStarts, 0, 'clicking empty space near an axis must not grab a joint');
    assert.equal(controls.manipulating, null);

    // The robot itself is still draggable.
    const [robotX, robotY] = screenOf(camera, robotMesh);
    canvas.dispatchEvent(mouseEvent(window, 'mousemove', robotX, robotY));
    assert.equal(controls.hovered?.name, 'arm');

    canvas.dispatchEvent(mouseEvent(window, 'mousedown', robotX, robotY));
    assert.equal(dragStarts, 1);
    assert.equal(controls.manipulating?.name, 'shoulder');

    controls.dispose();
});

test('visible axis helpers stay unpickable even when the axes toggle is on', () => {
    const { window, canvas, camera, scene, model, helperMesh } = createFixture();
    // Mimic the "Joint Axes" toggle: the helper group is now visible.
    helperMesh.parent.visible = true;
    const controls = new PointerJointDragControls(scene, camera, canvas, model);

    const [x, y] = screenOf(camera, helperMesh);
    canvas.dispatchEvent(mouseEvent(window, 'mousemove', x, y));
    assert.equal(controls.hovered, null);

    controls.dispose();
});
