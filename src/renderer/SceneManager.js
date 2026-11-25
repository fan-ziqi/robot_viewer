import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { PointerJointDragControls } from '../utils/JointDragControls.js';
import { ModelLoaderFactory } from '../loaders/ModelLoaderFactory.js';
import { EnvironmentManager } from './EnvironmentManager.js';
import { VisualizationManager } from './VisualizationManager.js';
import { InertialVisualization } from './InertialVisualization.js';
import { ConstraintManager } from './ConstraintManager.js';
import { CoordinateAxesManager } from './CoordinateAxesManager.js';
import { HighlightManager } from './HighlightManager.js';
import { MeasurementManager } from './MeasurementManager.js';

/**
 * SceneManager - Core scene management and coordination
 * Delegates specialized tasks to dedicated managers
 */
export class SceneManager {
    constructor(canvas) {
        this.canvas = canvas;
        this.scene = new THREE.Scene();

        // On-demand rendering flags
        this._dirty = false;
        this._renderingPaused = false;

        // Event system
        this._eventListeners = {};

        // Camera
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        this.camera = new THREE.PerspectiveCamera(75, width / height, 0.1, 1000);
        this.camera.position.set(2, 2, 2);
        this.camera.lookAt(0, 0, 0);

        // Renderer
        this.renderer = new THREE.WebGLRenderer({
            canvas: canvas,
            antialias: true
        });
        this.renderer.setSize(width, height);
        this.renderer.setPixelRatio(window.devicePixelRatio);

        // Enable shadows
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

        // Controls
        this.controls = new OrbitControls(this.camera, canvas);
        this.controls.enableDamping = false;
        this.controls.enablePan = true;
        this.controls.panSpeed = 1.0;
        this.controls.enableZoom = true;
        this.controls.enableRotate = true;
        this.controls.screenSpacePanning = true;
        this.controls.target.set(0, 0, 0);

        // Mark as needing render on controls change
        this.controls.addEventListener('change', () => this.redraw());

        // Set mouse buttons
        if (this.controls.mouseButtons) {
            this.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
            this.controls.mouseButtons.MIDDLE = THREE.MOUSE.DOLLY;
            this.controls.mouseButtons.RIGHT = THREE.MOUSE.PAN;
        }

        // Set default background color
        this.updateBackgroundColor();

        // Listen for theme changes
        this.setupThemeListener();

        // Environment manager
        this.environmentManager = new EnvironmentManager(this.scene);
        this.environmentManager.setupLights();
        this.environmentManager.setupGroundPlane();

        // Initialize environment map with renderer for reflections
        this.environmentManager.initializeEnvironmentMap(this.renderer);

        // Keep references to ground and lights (compatibility)
        this.groundPlane = this.environmentManager.groundPlane;
        this.referenceGrid = this.environmentManager.referenceGrid;
        this.directionalLight = this.environmentManager.getDirectionalLight();
        this.ambientLight = this.environmentManager.lights.ambient;
        this.fillLight = this.environmentManager.lights.fill;

        // Initialize specialized managers
        this.visualizationManager = new VisualizationManager(this);
        this.inertialVisualization = new InertialVisualization(this);
        this.constraintManager = new ConstraintManager(this);
        this.axesManager = new CoordinateAxesManager(this);
        this.highlightManager = new HighlightManager(this);
        this.measurementManager = new MeasurementManager(this);

        // Current model
        this.currentModel = null;
        this.ignoreLimits = false;
        this.poseController = null;
        this._draggedJointName = null;

        // Drag controls
        this.dragControls = null;
        // User preference for dragging joints directly on the model; suspended
        // temporarily while another interaction mode (e.g. MuJoCo) owns input.
        this.jointDragEnabled = true;
        this.jointDragSuspended = false;

        // Window resize - use ResizeObserver to listen for canvas container size changes
        this.setupResizeObserver();

        // The application owns the single animation loop. Mark the initial
        // scene dirty so its first tick renders it.
        this.redraw();
    }

    // ==================== Render Loop ====================

    /**
     * Mark scene as needing re-render (on-demand rendering)
     */
    redraw() {
        this._dirty = true;
    }

    pauseRendering() {
        this._renderingPaused = true;
    }

    resumeRendering() {
        this._renderingPaused = false;
    }

    render() {
        // If rendering is paused, don't render
        if (this._renderingPaused) {
            return false;
        }
        // Render immediately (for scenes requiring immediate update)
        this.renderer.render(this.scene, this.camera);
        this.viewGizmo?.update();
        this._dirty = false;
        return true;
    }

    /**
     * Render a frame only when scene state has changed.
     */
    renderIfNeeded() {
        if (!this._dirty) {
            return false;
        }
        return this.render();
    }

    // ==================== Model Management ====================

    addModel(model) {
        // Clear previous model
        if (this.currentModel && this.currentModel.threeObject) {
            this.removeModel(this.currentModel);
        }

        this.currentModel = model;

        if (!model.threeObject) {
            return;
        }

        // Check if single mesh model (no joints)
        const isSingleMesh = !model.joints || model.joints.size === 0;

        if (isSingleMesh) {
            // Single mesh file: add directly to scene, no world rotation
            // DAE file's ColladaLoader already handles Z-up to Y-up conversion
            this.scene.add(model.threeObject);
        } else {
            // Complete robot model (URDF/MJCF/USD): use world object for coordinate system conversion
            // Ensure world object exists (default +Z coordinate system)
            if (!this.world) {
                this.world = new THREE.Object3D();
                this.scene.add(this.world);
                // Default set to +Z coordinate system
                this.world.rotation.set(-Math.PI / 2, 0, 0);
            }

            // Add model to world
            this.world.add(model.threeObject);

            // Read and apply current coordinate system setting
            const upSelect = document.getElementById('up-select');
            if (upSelect) {
                this.setUp(upSelect.value || '+Z');
            }
        }

        // Extract visual and collision bodies
        this.visualizationManager.extractVisualAndCollision(model);

        // Calculate model size for dynamic axis adjustment
        let modelSize = 1.0; // Default value
        try {
            if (model.threeObject) {
                model.threeObject.updateMatrixWorld(true);
                const bbox = this.getModelBoundingBox(model.threeObject);
                if (!bbox.isEmpty()) {
                    const size = bbox.getSize(new THREE.Vector3());
                    modelSize = Math.max(size.x, size.y, size.z);
                }
            }
        } catch (error) {
            // Failed to calculate model size, using default
        }

        // Create local coordinate system for each link (pass model size)
        this.axesManager.clearAllLinkAxes();
        if (model.links) {
            model.links.forEach((link, linkName) => {
                this.axesManager.createLinkAxes(link, linkName, modelSize);
            });
        }

        // Create rotation axes for each revolute joint
        this.axesManager.clearAllJointAxes();
        if (model.joints) {
            let rotaryJointCount = 0;
            model.joints.forEach((joint, jointName) => {
                if (this.axesManager.createJointAxis(joint, jointName)) {
                    rotaryJointCount++;
                }
            });
        }

        // Extract COM and inertia information
        this.inertialVisualization.extractInertialProperties(model);

        // Visualize parallel mechanism constraints
        this.constraintManager.visualizeConstraints(model, this.world);

        // Apply constraints on initialization to ensure initial state satisfies constraints
        if (model.constraints && model.constraints.size > 0) {
            this.constraintManager.applyConstraints(model, null);
        }

        // Initialize drag controls
        this.initDragControls(model);

        // Update environment (adjust ground position and shadows, but not camera)
        // Don't adjust camera on first time, wait for mesh to load completely
        this.updateEnvironment(false);

        if (isSingleMesh) {
            // Single mesh: synchronous loading, delay camera adjustment to keep snapshot occlusion
            // Use requestAnimationFrame to ensure rendering completes
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    this.updateEnvironment(true);

                    // Trigger model ready event
                    this.emit('modelReady', model);
                });
            });
        } else {
            // URDF/MJCF model: mesh files are loaded asynchronously, need to delay
            // Multiple extractions to catch meshes loaded at different times
            setTimeout(() => {
                this.visualizationManager.extractVisualAndCollision(model);
            }, 100);

            setTimeout(() => {
                this.visualizationManager.extractVisualAndCollision(model);
                this.updateEnvironment(true);
                this.emit('modelReady', model);
            }, 1000);

            setTimeout(() => {
                this.visualizationManager.extractVisualAndCollision(model);
            }, 2500);
        }
    }

    removeModel(model) {
        if (model && model.threeObject && model.threeObject.parent) {
            model.threeObject.parent.remove(model.threeObject);
        }

        // Clear all managers
        this.axesManager.clear();
        this.visualizationManager.clear();
        this.inertialVisualization.clear();
        this.constraintManager.clear();
        this.measurementManager.clear();
        this.highlightManager.clearHighlight();

        // Clear drag controls
        if (this.dragControls) {
            this.dragControls.dispose();
            this.dragControls = null;
        }

        this.currentModel = null;
    }

    // ==================== Environment & Camera ====================

    /**
     * Calculate renderable model bounds while ignoring display stand-ins for
     * unbounded scene primitives (for example an infinite MJCF floor plane).
     * Such meshes still render, but must not make a small robot disappear when
     * the camera auto-fits the complete scene.
     */
    getModelBoundingBox(object) {
        const bounds = new THREE.Box3();
        const childBounds = new THREE.Box3();
        let hasExcludedGeometry = false;

        object.updateWorldMatrix(true, true);
        object.traverse(child => {
            if (!child.geometry ||
                (!child.isMesh && !child.isLine && !child.isPoints)) {
                return;
            }

            // Three.js Box3.setFromObject includes invisible descendants. For
            // framing, hidden collision bodies and helper axes must not count.
            let current = child;
            while (current) {
                if (!current.visible || current.userData?.excludeFromBounds) {
                    hasExcludedGeometry = hasExcludedGeometry ||
                        !!current.userData?.excludeFromBounds;
                    return;
                }
                if (current === object) break;
                current = current.parent;
            }

            if (!child.geometry.boundingBox) {
                child.geometry.computeBoundingBox();
            }
            if (!child.geometry.boundingBox) return;

            childBounds.copy(child.geometry.boundingBox).applyMatrix4(child.matrixWorld);
            bounds.union(childBounds);
        });

        // A floor-only file should still be frameable. The fallback is only
        // used when every renderable primitive was deliberately excluded.
        if (bounds.isEmpty() && hasExcludedGeometry) {
            bounds.setFromObject(object, true);
        }

        return bounds;
    }

    /**
     * Update environment (reference urdf-loaders' _updateEnvironment)
     * Auto-adjust ground position to robot lowest point, and update camera focus
     * @param {boolean} fitCamera - Whether to auto-adjust camera view (default false)
     */
    updateEnvironment(fitCamera = false) {
        const model = this.currentModel;
        if (!model || !model.threeObject) {
            return;
        }

        // Force update world matrix (including all children)
        // For single mesh, might not have world object
        if (this.world) {
            this.world.updateMatrixWorld(true);
        }
        model.threeObject.updateMatrixWorld(true);

        // Directly calculate entire model's bounding box in scene global coordinate system
        const bboxGlobal = this.getModelBoundingBox(model.threeObject);

        if (bboxGlobal.isEmpty()) {
            return;
        }

        const center = bboxGlobal.getCenter(new THREE.Vector3());
        const size = bboxGlobal.getSize(new THREE.Vector3());
        const minY = bboxGlobal.min.y;  // In scene global coordinate system, Y is vertical direction

        // Update ground position to model lowest point (robot touches ground)
        let groundChanged = false;
        if (this.groundPlane) {
            const newGroundY = minY;  // Move ground to robot lowest point
            const oldGroundY = this.groundPlane.position.y;
            this.groundPlane.position.y = newGroundY;

            // Also update grid position, keep aligned with ground
            if (this.referenceGrid) {
                const oldGridY = this.referenceGrid.position.y;
                this.referenceGrid.position.y = newGroundY;
                this.referenceGrid.updateMatrixWorld(true);
            }

            // Detailed debug info
            // If ground position changed, mark for measurement update
            if (Math.abs(oldGroundY - newGroundY) > 1e-6) {
                groundChanged = true;
            }
        }

        // If camera adjustment needed, perform auto-zoom and positioning
        if (fitCamera) {
            this.fitCameraToModel(bboxGlobal, center, size);
        }

        // If ground position changed, trigger measurement update callback
        if (groundChanged && this.onMeasurementUpdate) {
            this.onMeasurementUpdate();
        }

        // Update directional light shadow camera (reference urdf-loaders)
        const dirLight = this.directionalLight;
        if (dirLight && dirLight.castShadow) {
            // Use bounding sphere to set shadow camera range
            const sphere = bboxGlobal.getBoundingSphere(new THREE.Sphere());
            const minmax = sphere.radius;

            const cam = dirLight.shadow.camera;
            cam.left = cam.bottom = -minmax;
            cam.right = cam.top = minmax;

            // Make directional light follow model center
            const offset = dirLight.position.clone().sub(dirLight.target.position);
            dirLight.target.position.copy(center);
            dirLight.position.copy(center).add(offset);

            cam.updateProjectionMatrix();
        }

        this.redraw();
    }

    /**
     * Auto-adjust camera position to fit model size
     * View angle: oblique from side-back (looking at model from side-back)
     * @param {THREE.Box3} bbox - Model bounding box
     * @param {THREE.Vector3} center - Model center point
     * @param {THREE.Vector3} size - Model dimensions
     */
    fitCameraToModel(bbox, center, size) {
        // Calculate model's maximum dimension
        const maxDim = Math.max(size.x, size.y, size.z);

        if (maxDim < 0.001) {
            return;
        }

        // Calculate appropriate camera distance (based on FOV and model size)
        // Single mesh uses larger distance multiplier to avoid clipping
        const fov = this.camera.fov * (Math.PI / 180);

        // Check if single mesh model (no joints)
        const isSingleMesh = !this.currentModel || !this.currentModel.joints || this.currentModel.joints.size === 0;
        const distanceMultiplier = isSingleMesh ? 2.5 : 1.8;  // Single mesh: 2.5x distance, robot model: 1.8x distance

        const limitingFovTangent = Math.tan(fov / 2) * Math.min(1, this.camera.aspect);
        const distance = maxDim / (2 * limitingFovTangent) * distanceMultiplier;

        // Side-back oblique view:
        // - From right-back (X positive + Z negative)
        // - Slightly looking down (Y positive)
        // Standard oblique angle: horizontal 135 degrees (back-side), vertical about 35 degrees
        const horizontalAngle = Math.PI * 3 / 4;  // 135 degrees (right-back)
        const verticalAngle = Math.PI / 6;        // 30 degrees (slightly looking down)

        // Calculate camera position (relative to model center)
        const cameraOffset = new THREE.Vector3(
            distance * Math.cos(verticalAngle) * Math.sin(horizontalAngle),  // X: positive direction (right side)
            distance * Math.sin(verticalAngle),                               // Y: positive direction (top)
            -distance * Math.cos(verticalAngle) * Math.cos(horizontalAngle)  // Z: negative direction (back)
        );

        // Set camera position and target
        this.camera.position.copy(center).add(cameraOffset);
        this.controls.target.copy(center);

        // Update controls and camera
        this.controls.update();
        this.camera.updateProjectionMatrix();

        this.redraw();
    }

    /** Coordinate frame used by the visible model, before its own root transform. */
    getViewAxesQuaternion() {
        const parent = this.currentModel?.threeObject?.parent;
        if (parent) return parent.getWorldQuaternion(new THREE.Quaternion());
        if (this.world) return this.world.getWorldQuaternion(new THREE.Quaternion());

        // The empty viewer uses the same +Z-up frame as the default robot import.
        return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
    }

    /** Look from a signed model axis towards the current orbit target. */
    alignCameraToAxis(axis) {
        if (typeof axis !== 'string' || !/^[+-]?[XYZ]$/i.test(axis)) return false;
        const name = axis.slice(-1).toUpperCase();
        const frame = this.getViewAxesQuaternion();
        const direction = new THREE.Vector3();
        direction[name.toLowerCase()] = axis.startsWith('-') ? -1 : 1;
        direction.applyQuaternion(frame);

        const offset = this.camera.position.clone().sub(this.controls.target);
        const distance = offset.length() || 1;
        // Opposite endpoints overlap on screen in an aligned view. Clicking
        // the facing endpoint again makes the reverse view reachable.
        if (offset.clone().normalize().dot(direction) > 1 - 1e-8) direction.negate();

        if (Math.abs(direction.y) > 1 - 1e-8) {
            // OrbitControls clamps its polar angle away from the singularity.
            // Choose that tiny tilt explicitly so top/bottom views have a
            // stable roll, with another model axis pointing up on screen.
            const screenUp = new THREE.Vector3(0, name === 'Z' ? 1 : 0, name === 'Z' ? 0 : 1)
                .applyQuaternion(frame);
            direction.addScaledVector(screenUp, -Math.sign(direction.y) * 1e-6).normalize();
        }

        this.camera.position.copy(this.controls.target).addScaledVector(direction, distance);
        this.controls.update();
        this.camera.updateMatrixWorld();
        this.redraw();
        return true;
    }

    /**
     * Set coordinate system up direction
     */
    setUp(up) {
        if (!up) up = '+Z';
        up = up.toUpperCase();
        const sign = up.replace(/[^-+]/g, '')[0] || '+';
        const axis = up.replace(/[^XYZ]/gi, '')[0] || 'Z';

        const PI = Math.PI;
        const HALFPI = PI / 2;

        // If world doesn't exist, create it
        if (!this.world) {
            this.world = new THREE.Object3D();
            this.scene.add(this.world);
            // If current model in scene, move to world
            if (this.currentModel && this.currentModel.threeObject && this.currentModel.threeObject.parent === this.scene) {
                this.scene.remove(this.currentModel.threeObject);
                this.world.add(this.currentModel.threeObject);
            }
        }

        // Apply coordinate system rotation
        if (axis === 'X') {
            this.world.rotation.set(0, 0, sign === '+' ? HALFPI : -HALFPI);
        } else if (axis === 'Z') {
            this.world.rotation.set(sign === '+' ? -HALFPI : HALFPI, 0, 0);
        } else if (axis === 'Y') {
            this.world.rotation.set(sign === '+' ? 0 : PI, 0, 0);
        }

        // Ensure matrix update
        this.world.updateMatrixWorld(true);

        // Trigger render immediately to show coordinate system change
        this.redraw();
    }

    /**
     * Get the world wrapper object's quaternion (used for coordinate system conversion).
     * Returns null if no world wrapper exists (e.g., single-mesh models).
     */
    getWorldWrapperQuaternion() {
        if (!this.world) return null;
        return this.world.quaternion.clone();
    }

    /**
     * Set ground visibility
     */
    setGroundVisible(visible) {
        if (this.groundPlane) {
            this.groundPlane.visible = visible;
            this.redraw();
        }
    }

    /**
     * Set ground grid visibility
     */
    setGridVisible(visible) {
        if (this.referenceGrid) {
            this.referenceGrid.visible = visible;
            this.redraw();
        }
    }

    /**
     * Focus object (center camera on object)
     */
    focusObject(object) {
        if (!object) return;

        // Calculate object's bounding box
        const box = new THREE.Box3().setFromObject(object);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());

        // Calculate appropriate camera distance
        const maxDim = Math.max(size.x, size.y, size.z);
        const fov = this.camera.fov * (Math.PI / 180);
        let cameraDistance = Math.abs(maxDim / Math.sin(fov / 2)) * 1.5;

        // Get current camera direction
        const direction = new THREE.Vector3();
        this.camera.getWorldDirection(direction);

        // Set camera position
        const newCameraPosition = center.clone().sub(direction.multiplyScalar(cameraDistance));
        this.camera.position.copy(newCameraPosition);

        // Update controls target
        this.controls.target.copy(center);
        this.controls.update();

        this.redraw();
    }

    // ==================== Drag Controls ====================

    setPoseController(poseController) {
        this.poseController = poseController;
    }

    initDragControls(model) {
        if (this.dragControls) {
            this.dragControls.dispose();
        }

        this.dragControls = new PointerJointDragControls(
            this.scene,
            this.camera,
            this.canvas,
            model
        );

        // Pass renderer reference for rendering during drag
        this.dragControls.renderer = this.renderer;

        // Pass ignoreLimits flag to model's userData (need to set in two locations)
        if (model) {
            // Set on model object itself
            if (!model.userData) {
                model.userData = {};
            }
            model.userData.ignoreLimits = this.ignoreLimits;

            // Set on model's threeObject
            if (model.threeObject) {
                if (!model.threeObject.userData) {
                    model.threeObject.userData = {};
                }
                model.threeObject.userData.ignoreLimits = this.ignoreLimits;
            }
        }

        // Also pass model itself to dragControls
        this.dragControls.model = model;

        this.dragControls.onUpdateJoint = (joint, angle) => {
            // Check ignoreLimits flag (try getting from multiple locations, ensure reading latest value)
            const checkIgnoreLimits = this.ignoreLimits ||
                                     (model && model.userData && model.userData.ignoreLimits) ||
                                     (this.dragControls && this.dragControls.model &&
                                      this.dragControls.model.userData &&
                                      this.dragControls.model.userData.ignoreLimits);

            this._draggedJointName = joint.name;

            if (this.poseController) {
                this.poseController.setJointValue(joint.name, angle, {
                    source: 'viewport',
                    commit: false,
                    ignoreLimits: checkIgnoreLimits
                });
            } else {
                if (!checkIgnoreLimits && joint.limits) {
                    angle = Math.max(joint.limits.lower, Math.min(joint.limits.upper, angle));
                }

                ModelLoaderFactory.setJointAngle(model, joint.name, angle);
                joint.currentValue = angle;
                this.constraintManager.applyConstraints(model, joint);
                this.redraw();

                if (this.onMeasurementUpdate) {
                    this.onMeasurementUpdate();
                }
            }
        };

        // Hover highlight callback (handle immediately, like urdf-loaders)
        this.dragControls.onHover = (link) => {
            if (link) {
                this.highlightManager.highlightLink(link, this.currentModel);
            }
        };

        this.dragControls.onUnhover = (link) => {
            if (link) {
                this.highlightManager.unhighlightLink(link, this.currentModel);
            }
        };

        this.dragControls.onDragStart = (link) => {
            this.controls.enabled = false;

            // If joint axes switch on, temporarily show only dragging joint's rotation axis
            if (link && link.threeObject) {
                // Find link's parent joint
                let currentLink = link.threeObject;
                while (currentLink) {
                    const parentObject = currentLink.parent;
                    if (parentObject && (parentObject.type === 'URDFJoint' || parentObject.isURDFJoint)) {
                        const jointName = parentObject.name;
                        if (jointName && model.joints && model.joints.has(jointName)) {
                            const joint = model.joints.get(jointName);
                            if (joint.type !== 'fixed') {
                                this.axesManager.showOnlyJointAxis(joint);
                                break;
                            }
                        }
                    }
                    currentLink = parentObject;
                }
            }
        };

        this.dragControls.onDragEnd = (link) => {
            this.controls.enabled = true;

            if (this.poseController && this._draggedJointName) {
                this.poseController.commitJointValue(this._draggedJointName, { source: 'viewport' });
            }
            this._draggedJointName = null;

            // Restore all joint axes display
            this.axesManager.restoreAllJointAxes();

            // Only update environment after drag ends (ground position, shadows, etc.)
            this.updateEnvironment();
        };

        // A new model always inherits the current toolbar preference.
        this.applyJointDragEnabled();
    }

    // ==================== Joint Drag Interaction ====================

    /**
     * Enable or disable dragging joints directly on the model.
     * Keeps the user's preference separate from temporary suspensions.
     */
    setJointDragEnabled(enabled) {
        this.jointDragEnabled = !!enabled;
        this.applyJointDragEnabled();
    }

    /**
     * Temporarily suspend joint dragging (for example while MuJoCo simulation
     * runs) without overwriting the user's toolbar preference.
     */
    setJointDragSuspended(suspended) {
        this.jointDragSuspended = !!suspended;
        this.applyJointDragEnabled();
    }

    /**
     * Push the effective drag state to the current controls, if any.
     */
    applyJointDragEnabled() {
        const enabled = this.jointDragEnabled && !this.jointDragSuspended;
        if (this.dragControls) {
            this.dragControls.setEnabled(enabled);
        }
        return enabled;
    }

    // ==================== Core Settings ====================

    setIgnoreLimits(ignore) {
        this.ignoreLimits = ignore;

        // Update model's userData (need to set in two locations)
        if (this.currentModel) {
            // Set on model object itself
            if (!this.currentModel.userData) {
                this.currentModel.userData = {};
            }
            this.currentModel.userData.ignoreLimits = ignore;

            // Set on model's threeObject
            if (this.currentModel.threeObject) {
                if (!this.currentModel.threeObject.userData) {
                    this.currentModel.threeObject.userData = {};
                }
                this.currentModel.threeObject.userData.ignoreLimits = ignore;
            }
        }

        // Update drag controls' model reference
        if (this.dragControls && this.dragControls.model) {
            if (!this.dragControls.model.userData) {
                this.dragControls.model.userData = {};
            }
            this.dragControls.model.userData.ignoreLimits = ignore;

            if (this.dragControls.model.threeObject) {
                if (!this.dragControls.model.threeObject.userData) {
                    this.dragControls.model.threeObject.userData = {};
                }
                this.dragControls.model.threeObject.userData.ignoreLimits = ignore;
            }
        }
    }

    // ==================== Mesh Coordinate System Display ====================

    /**
     * Show mesh local coordinate system and grid
     */
    showMeshCoordinateSystem(meshObject) {
        if (!meshObject) {
            return;
        }
        // Clear previous coordinate system and grid helpers
        this.clearMeshHelper();

        // Find actual mesh (meshObject might be Group)
        let actualMesh = null;
        meshObject.traverse((child) => {
            if (child.isMesh && !actualMesh) {
                actualMesh = child;
            }
        });

        if (!actualMesh) {
            return;
        }
        // Calculate mesh bounding box to determine appropriate axes size
        actualMesh.geometry.computeBoundingBox();
        const bbox = new THREE.Box3().setFromObject(actualMesh);
        const size = bbox.getSize(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z);
        const center = bbox.getCenter(new THREE.Vector3());

        // Create axes helper - reasonably scaled based on model size
        const axesSize = Math.max(maxDim * 2.5, 0.5); // 2.5x model size, minimum 0.5m
        const axesGroup = new THREE.Group();
        axesGroup.name = 'meshCoordinateAxes';

        // Create three axes (X-red, Y-green, Z-blue)
        const axisRadius = Math.max(axesSize * 0.02, 0.008); // Axis thickness 2% of length, minimum 8mm
        const axisGeometry = new THREE.CylinderGeometry(axisRadius, axisRadius, axesSize, 16);
        // X axis (red)
        const xAxisMaterial = new THREE.MeshPhongMaterial({
            color: 0xff0000,
            shininess: 30,
            depthTest: true,
            side: THREE.DoubleSide
        });
        const xAxis = new THREE.Mesh(axisGeometry, xAxisMaterial);
        xAxis.position.x = axesSize / 2;
        xAxis.rotation.z = -Math.PI / 2;
        xAxis.castShadow = false;
        xAxis.receiveShadow = false;
        xAxis.name = 'xAxis';
        axesGroup.add(xAxis);

        // Y axis (green)
        const yAxisMaterial = new THREE.MeshPhongMaterial({
            color: 0x00ff00,
            shininess: 30,
            depthTest: true,
            side: THREE.DoubleSide
        });
        const yAxis = new THREE.Mesh(axisGeometry, yAxisMaterial);
        yAxis.position.y = axesSize / 2;
        yAxis.castShadow = false;
        yAxis.receiveShadow = false;
        yAxis.name = 'yAxis';
        axesGroup.add(yAxis);

        // Z axis (blue)
        const zAxisMaterial = new THREE.MeshPhongMaterial({
            color: 0x0000ff,
            shininess: 30,
            depthTest: true,
            side: THREE.DoubleSide
        });
        const zAxis = new THREE.Mesh(axisGeometry, zAxisMaterial);
        zAxis.position.z = axesSize / 2;
        zAxis.rotation.x = Math.PI / 2;
        zAxis.castShadow = false;
        zAxis.receiveShadow = false;
        zAxis.name = 'zAxis';
        axesGroup.add(zAxis);

        // Add directly to meshObject, display at its local coordinate system origin
        meshObject.add(axesGroup);
        // Create wireframe helper (WireframeGeometry)
        const wireframeGeometry = new THREE.WireframeGeometry(actualMesh.geometry);
        const wireframeMaterial = new THREE.LineBasicMaterial({
            color: 0x00ff00, // Green wireframe
            linewidth: 1,
            transparent: true,
            opacity: 0.6,
            depthTest: true
        });
        const wireframe = new THREE.LineSegments(wireframeGeometry, wireframeMaterial);
        wireframe.name = 'meshWireframe';

        // Add wireframe as sibling node of actualMesh, maintain same local transform
        if (actualMesh.parent) {
            wireframe.position.copy(actualMesh.position);
            wireframe.rotation.copy(actualMesh.rotation);
            wireframe.scale.copy(actualMesh.scale);
            actualMesh.parent.add(wireframe);
        }

        // Save references for later cleanup
        this.meshCoordinateAxes = axesGroup;
        this.meshWireframe = wireframe;

        // Update matrix to ensure immediate display
        if (axesGroup.parent) {
            axesGroup.parent.updateMatrixWorld(true);
        }
        if (wireframe && wireframe.parent) {
            wireframe.parent.updateMatrixWorld(true);
        }

        // Force re-render multiple times to ensure axes display
        this.redraw();
        this.render();
        requestAnimationFrame(() => {
            this.redraw();
            this.render();
        });

        // Clear highlight (don't auto-highlight mesh)
        this.highlightManager.clearHighlight();

        this.redraw();    }

    /**
     * Clear mesh helpers (coordinate system and wireframe)
     */
    clearMeshHelper() {
        if (this.meshCoordinateAxes) {
            if (this.meshCoordinateAxes.parent) {
                this.meshCoordinateAxes.parent.remove(this.meshCoordinateAxes);
            }
            this.meshCoordinateAxes = null;
        }

        if (this.meshWireframe) {
            if (this.meshWireframe.parent) {
                this.meshWireframe.parent.remove(this.meshWireframe);
            }
            this.meshWireframe = null;
        }

        this.redraw();
    }

    // ==================== Visual Transparency Update ====================

    /**
     * Update visual model transparency
     * When COM, axes, or joint axes enabled, set model to semi-transparent
     * Note: Only affects robot models with joints, not single meshes
     */
    updateVisualTransparency() {
        // Check if single mesh model (no joints)
        const isSingleMesh = !this.currentModel || !this.currentModel.joints || this.currentModel.joints.size === 0;

        this.visualizationManager.updateVisualTransparency(
            this.inertialVisualization.showCOM,
            this.axesManager.showAxesEnabled,
            this.axesManager.showJointAxesEnabled,
            isSingleMesh
        );
    }

    // ==================== Theme & Resize ====================

    setupThemeListener() {
        const observer = new MutationObserver(() => {
            this.updateBackgroundColor();
        });

        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['data-theme']
        });
    }

    updateBackgroundColor() {
        const theme = document.documentElement.getAttribute('data-theme') || 'dark';
        if (theme === 'light') {
            // Light theme: pure white background
            this.scene.background = new THREE.Color(0xffffff);
        } else {
            // Dark theme: medium gray background (easier to see model and shadows)
            this.scene.background = new THREE.Color(0x505050);
        }

        // Also update grid color to match theme
        if (this.environmentManager) {
            this.environmentManager.updateGridColorForTheme(theme);
        }

        // Trigger render immediately to show background color change
            this.redraw();
    }

    setupResizeObserver() {
        // Use ResizeObserver to listen for canvas container size changes
        const container = this.canvas.parentElement;
        if (!container) {
            window.addEventListener('resize', () => this.onWindowResize());
            return;
        }

        // Create ResizeObserver
        this.resizeObserver = new ResizeObserver(entries => {
            for (const entry of entries) {
                // Use contentBoxSize to get more precise dimensions
                if (entry.contentBoxSize) {
                    const contentBoxSize = Array.isArray(entry.contentBoxSize)
                        ? entry.contentBoxSize[0]
                        : entry.contentBoxSize;

                    const width = contentBoxSize.inlineSize;
                    const height = contentBoxSize.blockSize;

                    this.handleResize(width, height);
                } else {
                    // Fallback
                    this.onWindowResize();
                }
            }
        });

        // Start observing container
        this.resizeObserver.observe(container);
    }

    handleResize(width, height) {
        // Ensure dimensions are valid
        if (width === 0 || height === 0 || !isFinite(width) || !isFinite(height)) {
            return;
        }

        // Preserve framing along the smaller viewport dimension on rotation
        // and when a mobile drawer changes the available canvas space.
        const aspect = width / height;
        const distanceScale = Math.min(1, this.camera.aspect) / Math.min(1, aspect);
        this.camera.position.sub(this.controls.target).multiplyScalar(distanceScale).add(this.controls.target);
        this.camera.aspect = aspect;
        this.camera.updateProjectionMatrix();

        // Update renderer size
        this.renderer.setSize(width, height, true);
        this.renderer.setPixelRatio(window.devicePixelRatio);

        // Render immediately
        this.render();
    }

    onWindowResize() {
        // Get container's actual dimensions
        const width = this.canvas.clientWidth;
        const height = this.canvas.clientHeight;

        // Ensure dimensions are valid
        if (width === 0 || height === 0) {
            return;
        }

        this.handleResize(width, height);
    }

    // ==================== Event System ====================

    on(eventName, callback) {
        if (!this._eventListeners[eventName]) {
            this._eventListeners[eventName] = [];
        }
        this._eventListeners[eventName].push(callback);
    }

    off(eventName, callback) {
        if (!this._eventListeners[eventName]) return;
        this._eventListeners[eventName] = this._eventListeners[eventName].filter(cb => cb !== callback);
    }

    emit(eventName, ...args) {
        if (!this._eventListeners[eventName]) return;
        this._eventListeners[eventName].forEach(callback => callback(...args));
    }

    update() {
        this.controls.update();
    }
}
