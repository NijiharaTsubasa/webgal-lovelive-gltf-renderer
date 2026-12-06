import * as THREE from "three";
import {
  VRMSpringBoneJoint,
  VRMSpringBoneCollider,
  VRMSpringBoneColliderShapeSphere,
  VRMSpringBoneColliderShapeCapsule,
  VRMSpringBoneColliderShapePlane,
} from "@pixiv/three-vrm-springbone";
import { HUMANOID_BONE_NAMES } from "./skeleton-composer.js";
import { maximumStretch } from "./physics-math.js";
import { PhysicsPanelShape } from "./physics-panel.js";
import { PhysicsEdgeContact } from "./physics-edge.js";
import { SpringRig } from "./unity-springbone.js";
import { SpringBoneBinding } from "./unity-springbone-three.js";
import { MagicaClothBinding } from "./magica-cloth2/three-binding.js";
import { primitiveMesh } from "./cloth-geometry.js";
import { bindGenericSpringWind } from "./generic-wind.js";
import { collectSourceWindDraws } from "./source-wind.js";
export { maximumStretch } from "./physics-math.js";

const STEP = 1 / 60;
const vector = (value) => new THREE.Vector3(...value);
const depth = (node) => node.parent ? 1 + depth(node.parent) : 0;
const scaleOf = (node) => maximumStretch(node.matrixWorld);
const withinRoot = (root, node) => {
  for (let current = node; current; current = current.parent) if (current === root) return true;
  return false;
};

export function validatePhysics(value, source = "physics") {
  const fail = (message) => { throw new Error(`${source}: ${message}`); };
  const object = (v) => v && typeof v === "object" && !Array.isArray(v);
  const scalar = (v, min = 0, max = Infinity) => Number.isFinite(v) && v >= min && v <= max;
  const index = (v) => Number.isSafeInteger(v) && v >= 0;
  const xyz = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  if (!object(value)) fail("必须是对象");
  const { colliders = [], springs = [] } = value;
  if (!Array.isArray(colliders) || !Array.isArray(springs)) fail("colliders 和 springs 必须是数组");
  for (const c of colliders) {
    if (!object(c) || !["sphere", "capsule", "plane", "panel"].includes(c.shape) || !index(c.node)
      || !xyz(c.offset)) fail("碰撞体形状、节点或偏移无效");
    if (c.shape === "plane") {
      if (!xyz(c.normal) || Math.abs(Math.hypot(...c.normal) - 1) > 1e-5) fail("平面需要单位 normal");
    } else if (c.shape === "panel") {
      if (!Array.isArray(c.halfAxes) || c.halfAxes.length !== 2 || !c.halfAxes.every(xyz)
        || vector(c.halfAxes[0]).cross(vector(c.halfAxes[1])).lengthSq() === 0) fail("碰撞板需要两个非零且不平行的 halfAxes");
    } else if (!scalar(c.radius)) fail("碰撞半径无效");
    if (c.shape === "capsule" && (!object(c.tail) || !index(c.tail.node) || !xyz(c.tail.offset))) fail("胶囊需要有效 tail 端点");
  }
  const nodes = new Set();
  for (const s of springs) {
    if (!object(s) || !index(s.node) || !xyz(s.tail) || Math.hypot(...s.tail) < 1e-8
      || !scalar(s.radius) || !scalar(s.stiffness) || !scalar(s.damping, 0, 1)
      || !xyz(s.gravity) || !Array.isArray(s.colliders)
      || !s.colliders.every((i) => index(i) && i < colliders.length)) fail("摆动骨或碰撞引用无效");
    if (nodes.has(s.node)) fail(`重复摆动骨 ${s.node}`);
    nodes.add(s.node);
  }
  if (value.cloths !== undefined) {
    if (!Array.isArray(value.cloths)) fail("cloths 必须是数组");
    const meshes = new Set();
    for (const c of value.cloths) {
      if (!object(c) || !index(c.node) || !index(c.primitive)
        || !Array.isArray(c.fixed) || !c.fixed.length || !c.fixed.every(index)
        || new Set(c.fixed).size !== c.fixed.length
        || !scalar(c.radius) || !scalar(c.stiffness) || !scalar(c.damping, 0, 1)
        || !xyz(c.gravity) || !Array.isArray(c.colliders)
        || !c.colliders.every((i) => index(i) && i < colliders.length)) fail("布面、固定点或碰撞引用无效");
      const key = `${c.node}/${c.primitive}`;
      if (meshes.has(key)) fail(`重复布面 ${key}`);
      meshes.add(key);
    }
  }
  if (value.collisionEdges !== undefined) {
    if (!Array.isArray(value.collisionEdges)) fail("collisionEdges 必须是数组");
    for (const edge of value.collisionEdges) {
      if (!object(edge) || !Array.isArray(edge.springs) || edge.springs.length !== 2
        || !edge.springs.every((i) => index(i) && i < springs.length)
        || edge.springs[0] === edge.springs[1] || !Array.isArray(edge.colliders)
        || !edge.colliders.every((i) => index(i) && i < colliders.length)) fail("碰撞边或碰撞引用无效");
    }
  }
  if (value.source !== undefined) {
    if (!object(value.source)) fail("source 必须是对象");
    // verbatim source components on a Unity transform table (see docs/model_physics_spec.md)
    const sourceTable = (label, data) => {
      if (!object(data) || !Array.isArray(data.transforms) || !Array.isArray(data.components)) fail(`${label} 需要 transforms 和 components 数组`);
      const ids = new Set();
      const quat = (v) => Array.isArray(v) && v.length === 4 && v.every(Number.isFinite);
      for (const t of data.transforms) {
        if (!object(t) || typeof t.id !== "string" || typeof t.name !== "string"
          || !(t.parentId === null || typeof t.parentId === "string")
          || !xyz(t.localPosition) || !quat(t.localRotation) || !xyz(t.localScale)
          || !(t.node === undefined || t.node === null || index(t.node))) fail(`${label} transform 无效`);
        if (ids.has(t.id)) fail(`${label} transform ${t.id} 重复`);
        ids.add(t.id);
      }
      for (const t of data.transforms) if (t.parentId !== null && !ids.has(t.parentId)) fail(`${label} transform ${t.id} 的父节点不存在`);
      for (const c of data.components) {
        if (!object(c) || typeof c.class !== "string" || !ids.has(c.transformId) || !object(c.fields)) fail(`${label} component 无效`);
      }
    };
    if (value.source.unitySpringBone !== undefined) sourceTable("unitySpringBone", value.source.unitySpringBone);
    if (value.source.magicaCloth2 !== undefined) sourceTable("magicaCloth2", value.source.magicaCloth2);
  }
}

/** Resolve original component indices, including core nodes replaced by composition. */
export async function createModelPhysics(root, parts, { meshClothEnabled = true } = {}) {
  if (typeof meshClothEnabled !== "boolean") throw new Error("meshClothEnabled must be boolean");
  const definitions = [];
  const core = new Map();
  root.traverse((node) => { if (HUMANOID_BONE_NAMES.has(node.name)) core.set(node.name, node); });
  for (const part of parts) {
    if (!part.component.physics) continue;
    validatePhysics(part.component.physics, part.component.name);
    const nodes = await part.gltf.parser.getDependencies("node");
    const physics = structuredClone(part.component.physics);
    const binding = (index) => part.nodeBindings?.get(nodes[index]);
    const convertPoint = (index, point) => binding(index)
      ? vector(point).applyMatrix4(binding(index).localMatrix).toArray() : point;
    for (const c of physics.colliders ?? []) {
      c.offset = convertPoint(c.node, c.offset);
      if (c.tail) c.tail.offset = convertPoint(c.tail.node, c.tail.offset);
      const matrix = binding(c.node)?.localMatrix;
      if (matrix && c.shape === "plane") c.normal = vector(c.normal).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(matrix)).toArray();
      if (matrix && c.shape === "panel") c.halfAxes = c.halfAxes.map((axis) => vector(axis).applyMatrix3(new THREE.Matrix3().setFromMatrix4(matrix)).toArray());
      if (matrix && ["sphere", "capsule"].includes(c.shape)) c.radius *= maximumStretch(matrix);
    }
    definitions.push({
      physics,
      motionGroup: part.component.motionGroup ?? part.component.group,
      resolvePrimitive: (index, primitive) => {
        const node = nodes[index];
        const meshIndex = part.gltf.parser.json.nodes[index]?.mesh;
        const matches = [];
        node?.traverse((child) => {
          const association = part.gltf.parser.associations.get(child);
          if (child.isMesh && association?.meshes === meshIndex && association?.primitives === primitive) matches.push(child);
        });
        if (meshIndex === undefined || matches.length !== 1) {
          throw new Error(`${part.component.name}: physics 布面 ${index}/${primitive} 无法唯一解析`);
        }
        return matches[0];
      },
      resolve: (index) => {
        const node = nodes[index];
        if (!node) throw new Error(`${part.component.name}: physics node ${index} 不存在`);
        if (binding(index)) return binding(index).node;
        if (HUMANOID_BONE_NAMES.has(node.name)) {
          const target = core.get(node.name);
          if (!target) throw new Error(`${part.component.name}: physics 核心骨 ${node.name} 缺少合成绑定`);
          return target;
        }
        return node;
      },
    });
  }
  const result = new ModelPhysics(root, definitions, { meshClothEnabled });
  try {
    // generic cloths on a mesh the MagicaCloth2 port already simulates are its fallback data: drop them
    const generic = !meshClothEnabled || !result.magicaMeshes.size ? definitions : definitions.map((d) => ({ ...d, physics: { ...d.physics,
      cloths: (d.physics.cloths ?? []).filter((c) => !result.magicaMeshes.has(d.resolvePrimitive(c.node, c.primitive))) } }));
    if (meshClothEnabled && generic.some(({ physics }) => physics.cloths?.length)) {
      const { createMeshCloth } = await import("./mesh-cloth.js");
      result.meshCloth = await createMeshCloth(root, generic);
    }
    return result;
  } catch (error) {
    result.destroy();
    throw error;
  }
}

/** Secondary motion on the composed character. */
export class ModelPhysics {
  constructor(root, definitions, { meshClothEnabled = true } = {}) {
    this.root = root;
    this.enabled = true;
    this.wind = null;
    this.springWindApplied = false;
    this.records = [];
    this.sourceSprings = [];
    this.sourceMagica = [];
    this.magicaMeshes = new Set();
    this.colliders = [];
    this.collisionEdges = [];
    this.edgeContact = new PhysicsEdgeContact();
    this.accumulator = 0;
    this.frameAccumulator = 0;
    this.needsReset = true;
    this.warmupSteps = 30;
    this.activeOrigin = new THREE.Vector3();
    const owned = new Set();
    root.updateMatrixWorld(true);
    this.motionReference = root.getObjectByName("Hips");
    // Carry particles with whole-character travel without rotating their
    // frame: local animation and turning still produce secondary motion.
    this.translationCenter = new THREE.Object3D();
    this.updateTranslationCenter();
    this.previousReferencePosition = new THREE.Vector3();
    this.referencePosition = new THREE.Vector3();
    this.referenceRadius = 0;
    if (this.motionReference) {
      const center = root.worldToLocal(this.motionReference.getWorldPosition(new THREE.Vector3()));
      const point = new THREE.Vector3();
      root.traverse((node) => {
        if (HUMANOID_BONE_NAMES.has(node.name)) {
          root.worldToLocal(node.getWorldPosition(point));
          this.referenceRadius = Math.max(this.referenceRadius, point.distanceTo(center));
        }
      });
    }
    for (const { physics, resolve, resolvePrimitive, motionGroup } of definitions) {
      validatePhysics(physics);
      // Source-faithful MagicaCloth2 (physics.source.magicaCloth2, PreBuild cloths only).  Its BoneCloth bones and
      // MeshCloth meshes replace the generic springs / cloths the converter keeps as a fallback for them.
      const magicaNodes = new Set();
      const magicaSource = physics.source?.magicaCloth2;
      if (magicaSource) {
        const binding = new MagicaClothBinding(magicaSource, root, {
          resolve,
          resolvePrimitive: resolvePrimitive ?? ((index, primitive) => primitiveMesh(resolve(index), primitive)),
          meshClothEnabled,
        });
        // Like the game, the source-faithful solvers run after the animation and start from the animated pose, so they
        // may drive a node the Avatar maps as a Humanoid bone (the game itself does: see SpringBone below).
        for (const node of binding.drivenObjects) {
          if (owned.has(node)) throw new Error(`physics 重复控制节点 ${node.name}`);
          owned.add(node);
        }
        // the fallback springs are dropped on every bone a supported cloth lists, also the ones its selection leaves
        // invalid: the game simulates none of those, they follow the animation
        for (const node of binding.coveredObjects) magicaNodes.add(node);
        for (const m of binding.meshes) this.magicaMeshes.add(m.mesh);
        this.sourceMagica.push(binding);
      }
      const colliders = (physics.colliders ?? []).map((definition) => {
        const shape = definition.shape === "panel" ? new PhysicsPanelShape()
          : definition.shape === "plane" ? new VRMSpringBoneColliderShapePlane()
          : definition.shape === "capsule"
          ? new VRMSpringBoneColliderShapeCapsule()
          : new VRMSpringBoneColliderShapeSphere();
        // The upstream sphere/capsule normal is undefined exactly at its
        // center/axis. Retry the library's geometry query with a deterministic
        // infinitesimal probe; never propagate NaNs to the skin matrices.
        const collision = shape.calculateCollision.bind(shape);
        const probe = new THREE.Vector3();
        const pushed = new THREE.Vector3();
        shape.calculateCollision = (matrix, position, radius, normal) => {
          const distance = collision(matrix, position, radius, normal);
          if (!normal.toArray().every(Number.isFinite)) {
            for (const axis of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)]) {
              probe.copy(position).addScaledVector(axis, 1e-7);
              collision(matrix, probe, radius, normal);
              if (normal.toArray().every(Number.isFinite)) break;
            }
          }
          if (!normal.toArray().every(Number.isFinite)) throw new Error("physics 碰撞法向无法解析");
          // Upstream then projects onto the bone-length sphere. A correction
          // exactly onto its center has no direction; break that tie before
          // its division by zero, without changing the contact distance.
          if (distance < 0 && pushed.copy(position).addScaledVector(normal, -distance).distanceToSquared(this.activeOrigin) < 1e-16) {
            probe.set(Math.abs(normal.x) < .8 ? 1 : 0, Math.abs(normal.x) < .8 ? 0 : 1, 0);
            probe.addScaledVector(normal, -probe.dot(normal)).normalize();
            normal.addScaledVector(probe, 1e-5).normalize();
          }
          return distance;
        };
        const record = {
          definition, shape, collider: new VRMSpringBoneCollider(shape),
          node: resolve(definition.node),
          tailNode: definition.tail ? resolve(definition.tail.node) : null,
        };
        this.colliders.push(record);
        return record.collider;
      });
      const springs = [];   // indexed like physics.springs (null: replaced by MagicaCloth2)
      for (const definition of physics.springs ?? []) {
        const node = resolve(definition.node);
        if (magicaNodes.has(node)) { springs.push(null); continue; }
        if (owned.has(node)) throw new Error(`physics 重复控制节点 ${node.name}`);
        if (HUMANOID_BONE_NAMES.has(node.name)) throw new Error(`physics 不得覆盖 Humanoid 核心骨 ${node.name}`);
        owned.add(node);
        // An identity joint beneath the animated world frame lets the library
        // preserve its particles while the animation's reference pose changes.
        // No private library state or source-game simulation code is modified.
        const anchor = new THREE.Object3D();
        anchor.matrixAutoUpdate = false;
        anchor.matrix.copy(node.matrixWorld);
        const bone = new THREE.Object3D();
        const tail = new THREE.Object3D();
        tail.position.copy(vector(definition.tail));
        anchor.add(bone); bone.add(tail); anchor.updateMatrixWorld(true);
        const gravity = vector(definition.gravity);
        const joint = new VRMSpringBoneJoint(bone, tail, {
          stiffness: definition.stiffness,
          dragForce: definition.damping,
          hitRadius: definition.radius * scaleOf(node),
          gravityDir: gravity.clone().normalize(), gravityPower: gravity.length(),
        }, [{ colliders: definition.colliders.map((i) => colliders[i]) }]);
        joint.center = this.translationCenter;
        joint.setInitState();
        const record = { node, definition, anchor, bone, tail, joint, motionGroup, base: node.quaternion.clone(),
          output: node.quaternion.clone(), outputWorld: node.matrixWorld.clone() };
        this.records.push(record); springs.push(record);
      }
      for (const edge of physics.collisionEdges ?? []) {
        const records = edge.springs.map((i) => springs[i]);
        if (records.includes(null)) continue;
        const [left, right] = records;
        const ancestor = withinRoot(left.node, right.node) ? 0 : withinRoot(right.node, left.node) ? 1 : -1;
        this.collisionEdges.push({ records, ancestor, colliders: edge.colliders.map((i) => this.colliders.find((r) => r.collider === colliders[i])) });
      }
      // Source-faithful UnityChan SpringBone (physics.source.unitySpringBone): the game's own parameters and
      // algorithm, simulated in Unity space and bound to this skeleton by its rest pose.
      const source = physics.source?.unitySpringBone;
      if (source) {
        const rig = SpringRig.fromJSON(source);
        const byId = new Map();
        for (const t of source.transforms) if (t.node !== undefined && t.node !== null) byId.set(t.id, resolve(t.node));
        const binding = new SpringBoneBinding(rig, root, { find: (name, scope, id) => byId.get(id) ?? null });
        const objects = binding.drivenObjects;
        // A SpringBone may sit on a node the Avatar maps as a Humanoid bone: 7 costumes map Jaw to a front-hair spring
        // bone (TsuTsA_SP_HairFront01_01 ...).  In the game the Animator writes it, then SpringBone (LateUpdate) takes
        // that as its skin pose and replaces it with the spring result (dynamic ratio 1).  This solver does the same
        // after the animation here, so the bone is not protected.
        for (const node of objects) {
          if (owned.has(node)) throw new Error(`physics 重复控制节点 ${node.name}`);
          owned.add(node);
        }
        this.sourceSprings.push({ rig, binding, objects, base: objects.map((node) => node.quaternion.clone()) });
      }
    }
    this.records.sort((a, b) => depth(a.node) - depth(b.node));
    this.springNodes = new Set(this.records.map((r) => r.node));
    this.springWind = bindGenericSpringWind(root, this.records, this.referenceRadius);
    if (this.sourceMagica.length || this.sourceSprings.length) {
      const draws = collectSourceWindDraws(root);
      for (const m of this.sourceMagica) m.bindWind(draws);
      for (const s of this.sourceSprings) s.binding.bindWind(draws);
    }
    this.updateColliders();
  }

  beforeAnimation() {
    this.meshCloth?.beforeAnimation();
    for (const m of this.sourceMagica) m.restore();
    for (const r of this.records) { r.node.quaternion.copy(r.base); r.node.updateMatrix(); }
    for (const s of this.sourceSprings) s.objects.forEach((node, i) => { node.quaternion.copy(s.base[i]); node.updateMatrix(); });
  }

  setEnabled(enabled) {
    this.beforeAnimation();
    this.enabled = Boolean(enabled);
    this.meshCloth?.setEnabled(this.enabled);
    if (!this.enabled) for (const m of this.sourceMagica) m.release();
    this.reset();
    this.root.updateMatrixWorld(true);
  }

  /** Set the current world-space scene wind, with signed horizontal channels. */
  setWind(wind) {
    this.wind = wind && (wind.hair || wind.cloth || wind.accessory || wind.lift) ? wind : null;
  }

  reset(warmupSteps = 30, clothWarmupSteps = warmupSteps) {
    this.meshCloth?.reset(clothWarmupSteps);
    for (const m of this.sourceMagica) m.reset();
    this.warmupSteps = warmupSteps;
    this.needsReset = true;
    this.accumulator = 0;
    this.frameAccumulator = 0;
  }

  /** Advance the entire animated model at the same time as its collisions. */
  advance(delta, animate, afterPhysics = () => {}) {
    if (!Number.isFinite(delta) || delta < 0) throw new Error("physics delta 必须为非负有限数");
    const tick = (dt, secondsBeforeFrameEnd = 0) => {
      this.beforeAnimation();
      animate(dt, secondsBeforeFrameEnd);
      this.update(dt, false, true);
      afterPhysics();
      this.stepSourceMagica(dt);
      this.syncPose();
    };
    if (!this.enabled || (!this.records.length && !this.sourceSprings.length && !this.meshCloth?.records.length
      && !this.sourceMagica.some((m) => m.teams.length))) {
      tick(delta + this.frameAccumulator);
      this.frameAccumulator = 0;
      return;
    }
    // A suspended/background frame is a discontinuity, not hundreds of stale
    // collision steps. Preserve animation time and settle at its new pose.
    if (delta > .1) {
      this.beforeAnimation();
      animate(delta + this.frameAccumulator, 0);
      // Keep settled spring particles across a frame gap. Two steps retain
      // the recovery budget for Jolt's transported bounds and contacts.
      const preserveSpringParticles = !this.needsReset;
      this.reset(2);
      this.update(0, preserveSpringParticles, true);
      afterPhysics();
      this.stepSourceMagica(0);
      this.syncPose();
      return;
    }
    this.frameAccumulator += delta;
    const count = Math.floor((this.frameAccumulator + 1e-10) / STEP);
    this.frameAccumulator = Math.max(0, this.frameAccumulator - count * STEP);
    if (!count && this.needsReset) tick(0);
    for (let i = 0; i < count; i += 1) tick(STEP, this.frameAccumulator + (count - 1 - i) * STEP);
  }

  /**
   * MagicaCloth2 runs in Unity's AfterLateUpdate: after the animation, the SpringBones and every LateUpdate
   * behaviour (sub-bones, afterPhysics), once per rendered frame with the frame's delta time.
   */
  stepSourceMagica(delta) {
    if (!this.enabled) return;
    for (const m of this.sourceMagica) m.update(delta, this.wind);
  }

  updateColliders(matricesReady = false) {
    for (const r of this.colliders) {
      r.node.updateWorldMatrix(!matricesReady || !withinRoot(this.root, r.node), false);
      r.shape.offset.copy(vector(r.definition.offset)).applyMatrix4(r.node.matrixWorld);
      if (r.definition.shape === "plane") {
        r.shape.normal.copy(vector(r.definition.normal)).applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(r.node.matrixWorld));
      } else if (r.definition.shape === "panel") {
        const linear = new THREE.Matrix3().setFromMatrix4(r.node.matrixWorld);
        r.shape.halfAxes.forEach((axis, i) => axis.fromArray(r.definition.halfAxes[i]).applyMatrix3(linear));
      } else r.shape.radius = r.definition.radius * scaleOf(r.node);
      if (r.tailNode) {
        r.tailNode.updateWorldMatrix(!matricesReady || !withinRoot(this.root, r.tailNode), false);
        r.shape.tail.copy(vector(r.definition.tail.offset)).applyMatrix4(r.tailNode.matrixWorld);
      }
      r.collider.updateWorldMatrix(false, false);
    }
  }

  refreshWorldMatrices() {
    this.root.updateWorldMatrix(true, false);
    // Preserve updateMatrixWorld overrides, including SkinnedMesh bind matrices.
    this.root.updateMatrixWorld(true);
    // Resolvers may reference nodes outside the model's subtree.
    if (this.motionReference && !withinRoot(this.root, this.motionReference)) {
      this.motionReference.updateWorldMatrix(true, false);
    }
    for (const r of this.records) if (!withinRoot(this.root, r.node)) r.node.updateWorldMatrix(true, true);
    for (const r of this.colliders) {
      if (!withinRoot(this.root, r.node)) r.node.updateWorldMatrix(true, false);
      if (r.tailNode && !withinRoot(this.root, r.tailNode)) r.tailNode.updateWorldMatrix(true, false);
    }
    this.updateTranslationCenter();
  }

  refreshSpringOutput(node) {
    if (this.springNodes.has(node) || node.updateMatrixWorld !== THREE.Object3D.prototype.updateMatrixWorld
      || node.updateMatrix !== THREE.Object3D.prototype.updateMatrix) {
      node.updateMatrixWorld(true);
      return;
    }
    for (const child of node.children) this.refreshSpringOutput(child);
  }

  updateTranslationCenter() {
    const reference = this.motionReference ?? this.root;
    reference.updateWorldMatrix(true, false);
    const e = reference.matrixWorld.elements;
    this.translationCenter.matrixWorld.makeTranslation(e[12], e[13], e[14]);
  }

  applySpringWind(wind) {
    if (!this.springWind.length || (!wind && !this.springWindApplied)) return;
    this.springWindApplied = false;
    for (const binding of this.springWind) {
      const { record, channel, gain, lift } = binding;
      const horizontal = wind ? wind[channel] * gain : 0;
      const upward = wind ? wind.lift * lift : 0;
      if (!horizontal && !upward && !binding.active) continue;
      const settings = record.joint.settings;
      settings.gravityDir.fromArray(record.definition.gravity);
      binding.active = Boolean(horizontal || upward);
      if (binding.active) {
        this.springWindApplied = true;
        if (horizontal) settings.gravityDir.addScaledVector(wind.right, horizontal);
        if (upward) settings.gravityDir.addScaledVector(wind.up, upward);
      }
      settings.gravityPower = settings.gravityDir.length();
      settings.gravityDir.normalize();
    }
  }

  step(matricesReady = false, wind = this.wind) {
    if (!matricesReady) this.refreshWorldMatrices();
    this.updateColliders(true);
    this.applySpringWind(wind);
    for (const r of this.records) {
      r.node.quaternion.copy(r.base);
      r.node.updateWorldMatrix(!withinRoot(this.root, r.node), false);
      r.anchor.matrix.copy(r.node.matrixWorld);
      r.anchor.updateMatrixWorld(true);
      this.activeOrigin.setFromMatrixPosition(r.anchor.matrixWorld);
      r.joint.settings.hitRadius = r.definition.radius * scaleOf(r.node);
      r.joint.update(STEP);
      r.node.quaternion.copy(r.base).multiply(r.bone.quaternion);
      r.node.updateWorldMatrix(false, true);
    }
    this.solveCollisionEdges(true);
    // One game frame per fixed step (60 fps); the SpringManager itself integrates with 1/simulationFrameRate.
    for (const s of this.sourceSprings) s.binding.update(1, wind);
  }

  /** Preserve a corrected pose in public VRM particle state without rebasing animation. */
  syncPose() {
    if (!this.enabled) return;
    this.refreshWorldMatrices();
    for (const r of this.records) {
      if (r.output.equals(r.node.quaternion) && r.outputWorld.equals(r.node.matrixWorld)) continue;
      this.syncRecord(r, true);
      r.output.copy(r.node.quaternion);
      r.outputWorld.copy(r.node.matrixWorld);
    }
  }

  syncRecord(r, matricesReady = false) {
    r.node.updateWorldMatrix(!matricesReady || !withinRoot(this.root, r.node), false);
    // reset() restores the joint's identity quaternion. Temporarily anchor
    // that identity at the corrected pose so both particles start there.
    const final = r.node.quaternion.clone();
    r.anchor.matrix.copy(r.node.matrixWorld); r.anchor.updateMatrixWorld(true);
    r.joint.reset();
    r.node.quaternion.copy(r.base); r.node.updateWorldMatrix(false, false);
    r.anchor.matrix.copy(r.node.matrixWorld); r.anchor.updateMatrixWorld(true);
    r.node.quaternion.copy(final); r.node.updateWorldMatrix(false, true);
    r.bone.quaternion.copy(r.base).invert().multiply(r.node.quaternion);
    r.bone.updateMatrixWorld(true);
  }

  solveCollisionEdges(matricesReady = false) {
    if (!this.collisionEdges.length) return;
    if (!matricesReady) this.refreshWorldMatrices();
    const a = new THREE.Vector3(), b = new THREE.Vector3(), origin = new THREE.Vector3();
    const axis = new THREE.Vector3(), tangent = new THREE.Vector3(), desired = new THREE.Vector3();
    const rotation = new THREE.Quaternion(), parentRotation = new THREE.Quaternion();
    const gradients = [new THREE.Vector3(), new THREE.Vector3()];
    const changed = new Set();
    for (let iteration = 0; iteration < 8; iteration++) {
      let touching = false;
      for (const edge of this.collisionEdges) for (const collider of edge.colliders) {
        const [left, right] = edge.records;
        if (!withinRoot(this.root, left.node)) left.node.updateWorldMatrix(true, false);
        if (!withinRoot(this.root, right.node)) right.node.updateWorldMatrix(true, false);
        a.fromArray(left.definition.tail).applyMatrix4(left.node.matrixWorld);
        b.fromArray(right.definition.tail).applyMatrix4(right.node.matrixWorld);
        const ra = left.definition.radius * scaleOf(left.node), rb = right.definition.radius * scaleOf(right.node);
        const contact = this.edgeContact.query(a, b, ra, rb, collider);
        if (contact.distance >= -1e-6 * Math.max(1e-3, a.distanceTo(b))) continue;
        touching = true;
      const weights = [1 - contact.t, contact.t];
      if (edge.ancestor !== -1) {
        // A serial chain's upstream bone moves both endpoints. Compute its
        // angular correction at the weighted contact, rather than counting
        // the two endpoints as independent particles.
        const endpoints = [a, b];
        edge.records.forEach((r, i) => {
          origin.setFromMatrixPosition(r.node.matrixWorld);
          const point = i === edge.ancestor ? tangent.copy(a).lerp(b, contact.t) : endpoints[i];
          gradients[i].copy(point).sub(origin).cross(contact.normal);
          if (i !== edge.ancestor) gradients[i].multiplyScalar(weights[i]);
        });
        const denominator = gradients[0].lengthSq() + gradients[1].lengthSq();
        if (denominator < 1e-12) continue;
        for (const i of [edge.ancestor, 1 - edge.ancestor]) {
          const r = edge.records[i], gradient = gradients[i];
          const length = gradient.length();
          if (length === 0) continue;
          if (r.node.parent) r.node.parent.getWorldQuaternion(parentRotation); else parentRotation.identity();
          gradient.multiplyScalar(1 / length).applyQuaternion(parentRotation.invert());
          rotation.setFromAxisAngle(gradient, Math.atan(-contact.distance * length / denominator));
          r.node.quaternion.premultiply(rotation).normalize();
          r.node.updateWorldMatrix(false, true); changed.add(r);
        }
        continue;
      }
      const tangents = [];
        let denominator = 0;
        edge.records.forEach((r, i) => {
          origin.setFromMatrixPosition(r.node.matrixWorld);
          axis.copy(i ? b : a).sub(origin).normalize();
          tangent.copy(contact.normal).addScaledVector(axis, -contact.normal.dot(axis));
          tangents.push(tangent.clone());
          denominator += weights[i] ** 2 * tangent.lengthSq();
        });
        if (denominator < 1e-12) continue;
        edge.records.forEach((r, i) => {
          origin.setFromMatrixPosition(r.node.matrixWorld);
          axis.copy(i ? b : a).sub(origin);
          desired.copy(axis).addScaledVector(tangents[i], -contact.distance * weights[i] / denominator);
          if (!axis.lengthSq() || !desired.lengthSq()) return;
          rotation.setFromUnitVectors(axis.normalize(), desired.normalize());
          if (r.node.parent) r.node.parent.getWorldQuaternion(parentRotation); else parentRotation.identity();
          rotation.premultiply(parentRotation.clone().invert()).multiply(parentRotation);
          r.node.quaternion.premultiply(rotation).normalize();
          r.node.updateWorldMatrix(false, true); changed.add(r);
        });
      }
      if (!touching) break;
    }
    for (const r of changed) this.syncRecord(r, true);
  }

  update(delta, preserveSpringParticles = false, reuseAnimatedMatrices = false) {
    if (!Number.isFinite(delta) || delta < 0) throw new Error("physics delta 必须为非负有限数");
    for (const r of this.records) r.base.copy(r.node.quaternion);
    for (const s of this.sourceSprings) s.objects.forEach((node, i) => s.base[i].copy(node.quaternion));
    if (!this.enabled) return;
    this.refreshWorldMatrices();
    if (this.motionReference && this.referenceRadius > 0) {
      this.referencePosition.setFromMatrixPosition(this.motionReference.matrixWorld);
      // A whole-rig displacement exceeding its diameter in one simulation
      // step is a teleport (e.g. a translating clip wrapping to its start).
      // Keeping the old world-space particles would inject a huge impulse.
      // Scale with the character, and leave ordinary travel/inertia intact.
      const diameter = 2 * this.referenceRadius * scaleOf(this.root);
      if ((!this.needsReset || preserveSpringParticles) && this.referencePosition.distanceTo(this.previousReferencePosition) > diameter) {
        preserveSpringParticles = false;
        this.needsReset = true;
        this.warmupSteps = 2;
        this.accumulator = 0;
        this.meshCloth?.reset(2);
      }
      this.previousReferencePosition.copy(this.referencePosition);
    }
    if (this.needsReset) {
      if (!preserveSpringParticles) {
        for (const r of this.records) {
          r.anchor.matrix.copy(r.node.matrixWorld); r.anchor.updateMatrixWorld(true);
          r.joint.reset();
        }
      }
      for (const s of this.sourceSprings) s.binding.reset(0);
      // Settle initial overlap before the first displayed frame; this does not
      // change the animation/rest pose and is not a replacement default pose.
      for (let i = 0; i < this.warmupSteps; i += 1) this.step(true, null);
      this.needsReset = false;
    }
    this.accumulator += Math.min(delta, 0.1);
    while (this.accumulator + 1e-10 >= STEP) {
      this.step(true);
      this.accumulator -= STEP;
    }
    // Also retain the last simulated result on frames below one fixed step.
    for (const r of this.records) {
      r.node.quaternion.copy(r.base).multiply(r.bone.quaternion);
      r.output.copy(r.node.quaternion);
    }
    for (const s of this.sourceSprings) s.binding.writeSprings();
    if (reuseAnimatedMatrices && !this.sourceSprings.length) {
      // The animation snapshot is still current outside the spring subtrees.
      // Refresh those subtrees and preserve Three.js update hooks before PostPhysics.
      this.refreshSpringOutput(this.root);
    } else this.root.updateMatrixWorld(true);
    for (const r of this.records) r.outputWorld.copy(r.node.matrixWorld);
    if (this.wind) this.meshCloth?.update(delta, this.wind);
    else this.meshCloth?.update(delta);
  }

  destroy() {
    this.beforeAnimation();
    this.meshCloth?.destroy();
    this.meshCloth = null;
    for (const m of this.sourceMagica) m.destroy();
    this.sourceMagica.length = 0;
    this.magicaMeshes.clear();
    this.records.length = 0;
    this.springNodes.clear();
    this.springWind.length = 0;
    this.wind = null;
    this.sourceSprings.length = 0;
    this.colliders.length = 0;
    this.collisionEdges.length = 0;
  }
}
