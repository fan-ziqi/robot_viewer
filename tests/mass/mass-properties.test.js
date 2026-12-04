import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DOMParser, Document, Element } from 'linkedom';
import { Object3D, Vector3 } from 'three';
import URDFLoader from 'urdf-loader';
import { UnifiedRobotModel, Link, InertialProperties } from '../../src/models/UnifiedRobotModel.js';
import { URDFAdapter } from '../../src/adapters/URDFAdapter.js';
import { MJCFAdapter } from '../../src/adapters/MJCFAdapter.js';
import { InertialVisualization } from '../../src/renderer/InertialVisualization.js';
import {
    computeCenterOfMass,
    computeMassSummary,
    formatMass,
    getInertialOrigin,
    getLinkMass
} from '../../src/utils/MassProperties.js';

globalThis.DOMParser = DOMParser;
// urdf-loader checks `data instanceof Document/Element` before parsing a string
globalThis.Document ??= Document;
globalThis.Element ??= Element;
globalThis.XMLSerializer = class { serializeToString(doc) { return doc.toString(); } };

const close = (actual, expected, message = '', tolerance = 1e-9) => {
    assert.equal(actual.length, expected.length);
    actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < tolerance,
        `${message}: ${actual} != ${expected}`));
};

function addLink(model, name, mass, xyz, parentObject) {
    const link = new Link(name);
    if (mass !== null) {
        link.inertial = new InertialProperties();
        link.inertial.mass = mass;
        link.inertial.origin = { xyz, rpy: [0, 0, 0] };
    }
    link.threeObject = new Object3D();
    link.threeObject.name = name;
    parentObject?.add(link.threeObject);
    model.addLink(link);
    return link;
}

/**
 * base (1 kg, COM 0.1 above its origin) carries a 0.5 m offset joint frame
 * that rotates about z; arm (3 kg, COM 0.2 along its x axis) hangs from it.
 */
function twoLinkModel() {
    const model = new UnifiedRobotModel();
    model.threeObject = new Object3D();
    const base = addLink(model, 'base', 1, [0, 0, 0.1], model.threeObject);
    const joint = new Object3D();
    joint.position.set(0, 0, 0.5);
    base.threeObject.add(joint);
    addLink(model, 'arm', 3, [0.2, 0, 0], joint);
    model.threeObject.updateMatrixWorld(true);
    return { model, joint };
}

test('link mass ignores missing, non-numeric, zero and negative masses', () => {
    const link = new Link('l');
    assert.equal(getLinkMass(link), 0);
    link.inertial = new InertialProperties();
    for (const mass of [undefined, NaN, '', 0, -1]) {
        link.inertial.mass = mass;
        assert.equal(getLinkMass(link), 0, `mass ${mass}`);
    }
    link.inertial.mass = 2.5;
    assert.equal(getLinkMass(link), 2.5);
});

test('inertial origin accepts { xyz } and array forms', () => {
    close(getInertialOrigin({ origin: { xyz: [1, 2, 3] } }).toArray(), [1, 2, 3]);
    close(getInertialOrigin({ origin: [4, 5, 6] }).toArray(), [4, 5, 6]);
    close(getInertialOrigin({}).toArray(), [0, 0, 0]);
    close(getInertialOrigin(null).toArray(), [0, 0, 0]);
});

test('mass summary sums link masses and counts links without mass', () => {
    const model = new UnifiedRobotModel();
    addLink(model, 'a', 1.25, [0, 0, 0]);
    addLink(model, 'b', 3, [0, 0, 0]);
    addLink(model, 'dummy', null, null);
    addLink(model, 'zero', 0, [0, 0, 0]);
    assert.deepEqual(computeMassSummary(model), { totalMass: 4.25, linksWithMass: 2, linksWithoutMass: 2 });
    assert.deepEqual(computeMassSummary(new UnifiedRobotModel()),
        { totalMass: 0, linksWithMass: 0, linksWithoutMass: 0 });
    assert.equal(formatMass(4.25), '4.2500 kg');
});

test('whole-robot COM is the mass-weighted mean of link COMs and follows joints', () => {
    const { model, joint } = twoLinkModel();
    const com = computeCenterOfMass(model);
    assert.equal(com.mass, 4);
    // (1 * [0, 0, 0.1] + 3 * [0.2, 0, 0.5]) / 4
    close(com.position.toArray(), [0.15, 0, 0.4]);

    joint.rotation.z = Math.PI / 2;
    model.threeObject.updateMatrixWorld(true);
    close(computeCenterOfMass(model).position.toArray(), [0, 0.15, 0.4]);
});

test('whole-robot COM skips massless links and links without a scene object', () => {
    const { model } = twoLinkModel();
    addLink(model, 'sensor', null, null, model.getLink('base').threeObject);
    addLink(model, 'detached', 10, [5, 5, 5]).threeObject = null;
    close(computeCenterOfMass(model).position.toArray(), [0.15, 0, 0.4]);

    const resolveNone = () => null;
    assert.equal(computeCenterOfMass(model, resolveNone), null);
    assert.equal(computeCenterOfMass(new UnifiedRobotModel()), null);
});

test('URDF: total mass and COM come from the parsed <inertial> elements', () => {
    const urdf = `<robot name="arm">
      <link name="world"/>
      <link name="base"><inertial><origin xyz="0 0 0.1"/><mass value="1"/>
        <inertia ixx="1" iyy="1" izz="1" ixy="0" ixz="0" iyz="0"/></inertial></link>
      <link name="arm"><inertial><origin xyz="0.2 0 0"/><mass value="3"/>
        <inertia ixx="1" iyy="1" izz="1" ixy="0" ixz="0" iyz="0"/></inertial></link>
      <joint name="fix" type="fixed"><parent link="world"/><child link="base"/></joint>
      <joint name="turn" type="revolute"><parent link="base"/><child link="arm"/>
        <origin xyz="0 0 0.5"/><axis xyz="0 0 1"/>
        <limit lower="-3.14" upper="3.14" effort="1" velocity="1"/></joint>
    </robot>`;
    const robot = new URDFLoader().parse(urdf);
    const model = URDFAdapter.convert(robot, urdf);

    assert.deepEqual(computeMassSummary(model), { totalMass: 4, linksWithMass: 2, linksWithoutMass: 1 });
    robot.updateMatrixWorld(true);
    close(computeCenterOfMass(model).position.toArray(), [0.15, 0, 0.4]);

    robot.setJointValue('turn', Math.PI / 2);
    robot.updateMatrixWorld(true);
    close(computeCenterOfMass(model).position.toArray(), [0, 0.15, 0.4]);
});

test('MJCF: total mass and COM come from body <inertial> elements', async () => {
    const model = await MJCFAdapter.parse(`<mujoco><worldbody>
      <body name="base"><inertial pos="0 0 0.1" mass="1" diaginertia="1 1 1"/>
        <body name="arm" pos="0 0 0.5"><joint name="turn" axis="0 0 1"/>
          <inertial pos="0.2 0 0" mass="3" diaginertia="1 1 1"/>
          <body name="marker" pos="1 0 0"><geom size=".01"/></body>
        </body>
      </body></worldbody></mujoco>`);

    // The worldbody is not a body with mass and is not counted
    assert.deepEqual(computeMassSummary(model), { totalMass: 4, linksWithMass: 2, linksWithoutMass: 1 });
    model.threeObject.updateMatrixWorld(true);
    close(computeCenterOfMass(model).position.toArray(), [0.15, 0, 0.4]);

    MJCFAdapter.setJointAngle(model.getJoint('turn'), Math.PI / 2);
    model.threeObject.updateMatrixWorld(true);
    close(computeCenterOfMass(model).position.toArray(), [0, 0.15, 0.4]);
});

test('MJCF fixture: Franka Panda total mass equals the sum of its <inertial> masses', async () => {
    const xml = readFileSync(new URL('../fixtures/mjcf/franka_emika_panda/panda.xml', import.meta.url), 'utf8');
    const masses = [...xml.matchAll(/<inertial\b[^>]*\bmass="([^"]+)"/g)].map(match => parseFloat(match[1]));
    assert.equal(masses.length, 11);
    const model = await MJCFAdapter.parse(xml);
    const { totalMass, linksWithMass, linksWithoutMass } = computeMassSummary(model);
    close([totalMass], [masses.reduce((sum, mass) => sum + mass, 0)]);
    assert.equal(linksWithMass, 11);
    assert.equal(linksWithoutMass, 0);
});

test('total COM marker sits at the whole-robot COM in the model parent frame', () => {
    const { model, joint } = twoLinkModel();
    const world = new Object3D();
    world.rotation.set(-Math.PI / 2, 0, 0); // the viewer's default +Z up frame
    world.add(model.threeObject);

    const inertial = new InertialVisualization(null);
    inertial.extractInertialProperties(model);
    assert.equal(inertial.totalCOMMarker, null, 'marker is only created when enabled');

    inertial.toggleTotalCenterOfMass(true);
    const marker = inertial.totalCOMMarker;
    assert.ok(marker, 'marker created on toggle');
    assert.equal(marker.parent, world);
    assert.ok(marker.visible);
    close(marker.position.toArray(), [0.15, 0, 0.4]);
    const worldCOM = marker.getWorldPosition(new Vector3());
    close(worldCOM.toArray(), [0.15, 0.4, 0], 'rendered position');

    joint.rotation.z = Math.PI / 2;
    inertial.updateTotalCenterOfMass();
    close(marker.position.toArray(), [0, 0.15, 0.4], 'follows the joint');

    model.threeObject.visible = false; // e.g. during MuJoCo simulation
    inertial.updateTotalCenterOfMass();
    assert.equal(marker.visible, false);
    model.threeObject.visible = true;

    inertial.toggleTotalCenterOfMass(false);
    assert.equal(marker.visible, false);
    inertial.toggleTotalCenterOfMass(true);
    assert.ok(marker.visible);

    // Reloading the model keeps the setting and replaces the marker
    inertial.extractInertialProperties(model);
    assert.equal(marker.parent, null);
    assert.ok(inertial.totalCOMMarker && inertial.totalCOMMarker !== marker);

    inertial.clear();
    assert.equal(inertial.totalCOMMarker, null);
    assert.equal(world.children.length, 1, 'only the model is left');
});
