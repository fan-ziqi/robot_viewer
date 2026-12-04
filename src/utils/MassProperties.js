import * as THREE from 'three';
import { MathUtils } from './MathUtils.js';

/**
 * Mass properties of a whole robot, computed from the per-link inertial data
 * that every adapter stores in the UnifiedRobotModel.
 */

/**
 * Mass of a link, or 0 when the link has no usable inertial mass
 * (no inertial element, missing, non-numeric, zero or negative mass).
 * @param {Link} link
 * @returns {number}
 */
export function getLinkMass(link) {
    const mass = Number(link?.inertial?.mass);
    return Number.isFinite(mass) && mass > 0 ? mass : 0;
}

/**
 * Center of mass of a link in the link's own frame (the inertial origin).
 * Accepts both the { xyz: [...] } and plain array origin forms.
 * @param {InertialProperties} inertial
 * @param {THREE.Vector3} [target]
 * @returns {THREE.Vector3}
 */
export function getInertialOrigin(inertial, target = new THREE.Vector3()) {
    const origin = inertial?.origin;
    if (origin && origin.xyz) {
        return target.copy(MathUtils.xyzToVector3(origin.xyz));
    }
    if (Array.isArray(origin)) {
        return target.set(origin[0] || 0, origin[1] || 0, origin[2] || 0);
    }
    return target.set(0, 0, 0);
}

/**
 * Total mass of a robot model.
 * @param {UnifiedRobotModel} model
 * @returns {{ totalMass: number, linksWithMass: number, linksWithoutMass: number }}
 *   linksWithoutMass counts links that carry no mass, so the total may be
 *   incomplete when it is non-zero (e.g. MJCF bodies whose mass MuJoCo
 *   infers from geoms, or USD models). The MJCF worldbody is not counted.
 */
export function computeMassSummary(model) {
    const summary = { totalMass: 0, linksWithMass: 0, linksWithoutMass: 0 };
    if (!model?.links) return summary;

    model.links.forEach(link => {
        if (link.userData?.isWorldbody) return;
        const mass = getLinkMass(link);
        if (mass > 0) {
            summary.totalMass += mass;
            summary.linksWithMass++;
        } else {
            summary.linksWithoutMass++;
        }
    });
    return summary;
}

/**
 * Whole-robot center of mass in world coordinates for the current pose:
 * the mass-weighted mean of the link centers of mass.
 *
 * World matrices are read as they are; call updateMatrixWorld() on the
 * model first if joints were moved since the last render.
 *
 * @param {UnifiedRobotModel} model
 * @param {(link: Link) => THREE.Object3D|null} [resolveLinkObject] - Scene
 *   object of a link (defaults to link.threeObject)
 * @param {THREE.Vector3} [target] - Receives the world position
 * @returns {{ mass: number, position: THREE.Vector3 }|null} null when no
 *   link with mass has a scene object
 */
export function computeCenterOfMass(model, resolveLinkObject = link => link.threeObject, target = new THREE.Vector3()) {
    if (!model?.links) return null;

    const linkCOM = new THREE.Vector3();
    let totalMass = 0;
    target.set(0, 0, 0);

    model.links.forEach(link => {
        const mass = getLinkMass(link);
        if (mass === 0) return;

        const linkObject = resolveLinkObject(link);
        if (!linkObject) return;

        getInertialOrigin(link.inertial, linkCOM).applyMatrix4(linkObject.matrixWorld);
        target.addScaledVector(linkCOM, mass);
        totalMass += mass;
    });

    if (totalMass === 0) return null;
    return { mass: totalMass, position: target.divideScalar(totalMass) };
}

/**
 * Format a mass in kilograms for display, e.g. "12.3450 kg" (the precision
 * of the per-link mass in the hover info).
 * @param {number} mass
 * @returns {string}
 */
export function formatMass(mass) {
    return `${mass.toFixed(4)} kg`;
}
