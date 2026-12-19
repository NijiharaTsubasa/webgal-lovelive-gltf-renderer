import * as THREE from "three";
import { CharacterResourceOwner } from "./character-resource-owner.js";
import { ResourceGLTFLoader } from "./resource-gltf-loader.js";
import * as shaders from "./parameterized-renderer.js";
import { MotionPlayer } from "./motion-player.js";
import { ExpressionController, registerExpressionNodes } from "./expression-controller.js";
import { composeHumanoidHeadBody } from "./skeleton-composer.js";
import { fetchMotionPayload } from "./motion-binary.js";
import { validateMotionPayload } from "./motion-manifest.js";
import { BehaviorManager, indexNodesByName } from "./model-behaviors.js";
import { ResourcePackages } from "./resource-packages.js";
import { createModelPhysics } from "./model-physics.js";
import { IdlePose } from "./idle-pose.js";
import { ParameterPlayer } from "./garupa/player.js";
import { ParameterBodyPose } from "./garupa/body-pose.js";
import bodyCalibration from "./garupa/body-calibration.js";
import { CharacterFocus } from './character-focus.js';
import { createRenderProfileScope } from './render-profiles.js';

// Owns one character's runtime state. The host owns the scene, camera, renderer,
// resource catalog, clock and UI; none of those are assumed to be a preview page.
export class CharacterRenderer {
  constructor({ renderer, scene, camera, fetchResource = fetch, loader, resourcePackages = new ResourcePackages({ fetchResource }), meshClothEnabled = true }) {
    if (typeof meshClothEnabled !== "boolean") throw new Error("meshClothEnabled must be boolean");
    this.meshClothEnabled = meshClothEnabled;
    this.resourcePackages = resourcePackages;
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.ownedLoader = loader ? null : new ResourceGLTFLoader(fetchResource, { renderer });
    this.loader = loader ?? this.ownedLoader;
    this.fetchResource = (...args) => fetchResource(...args);
    this.generation = 0;
    this.motionGeneration = 0;
    this.commitQueue = Promise.resolve();
    this.physicsEnabled = true;
    this.shadersEnabled = true;
    this.elapsedTime = 0;
    this.root = null;
    this.config = null;
    this.motionGroup = null;
    this.faceDefinition = null;
    this.face = null;
    this.faceActiveRequested = true;
    this.faceMorphKeys = new Set();
    this.externalExpressionDriver = null;
    this.expressionControllers = [];
    this.rememberedFace = null;
    this.expressionName = "";
    this.motion = null;
    this.motionInfo = null;
    this.pendingMotion = null;
    this.idlePose = null;
    this.behaviors = null;
    this.physics = null;
    this.parts = [];
    this.modelResources = null;
    this.parameterRuntime = null;
    this.parameterAdapters = null;
    this.parameterPlayer = null;
    this.parameterBody = null;
    this.parameterFaceGeneration = 0;
    this.parameterExpressionGeneration = 0;
    this.parameterFaceActive = false;
    this.parameterFaceRequested = false;
    this.parameterFaceForPose = false;
    this.parameterFaceAdapter = null;
    this.parameterFacePreparation = null;
    this.parameterPose = null;
    this.parameterPoseBody = null;
    this.shaderScope = null;
    this.renderProfileScope = null;
    this.frameDelta = 0;
    this.focus = new CharacterFocus();
    this.focusAdapter = null;
    this.focusAdapterGeneration = 0;
  }

  get faceCapabilities() { return this.face?.getCapabilities(); }
  get canStopMotion() { return Boolean(this.parameterBody || this.motion?.motion?.program?.commands?.stop?.length); }

  configureParameterPlayback({ runtime, adapters, live2dNaturalMotion }) {
    this.live2dNaturalMotion = live2dNaturalMotion;
    this.parameterRuntime = runtime;
    this.parameterAdapters = adapters;
  }

  setFocus(value) { this.focus.set(value); }

  async initializeFocusAdapter() {
    const generation = ++this.focusAdapterGeneration;
    const root = this.root;
    const factory = await this.parameterAdapters?.focusFactory?.(this.motionGroup);
    if (generation !== this.focusAdapterGeneration || root !== this.root) return;
    this.focusAdapter?.dispose();
    this.focusAdapter = factory && root ? factory(this.expressionAdapterContext()) : null;
  }

  applyFocusEyes() {
    if (!this.parameterFaceActive) this.focusAdapter?.apply(this.focus);
  }

  ensureParameterPlayer() {
    return this.parameterPlayer ??= new ParameterPlayer(this.parameterRuntime, bodyCalibration);
  }

  expressionAdapterContext() {
    return { THREE, root: this.root, parts: this.parts,
      resolveNode: (role, name) => this.behaviors.resolveNode(role, name),
      getPoseParameterRanges: ids => Object.fromEntries(ids.flatMap(id => {
        const range = this.parameterPlayer?.store.ranges[id];
        return range ? [[id, { ...range }]] : [];
      })),
      getShaderRuntimes: shaders.getShaderRuntimes };
  }

  prepareParameterFaceAdapter() {
    if (this.parameterFacePreparation) return this.parameterFacePreparation;
    const root = this.root;
    if (!root) return;
    const generation = this.generation;
    this.parameterFacePreparation = Promise.resolve(this.parameterAdapters?.factory(this.motionGroup)).then(factory => {
      if (generation !== this.generation || !factory) return;
      this.focusAdapter?.restore();
      this.parameterFaceAdapter = factory(this.expressionAdapterContext());
    }).catch(error => {
      if (generation !== this.generation) return;
      this.parameterFacePreparation = null;
      throw error;
    });
    return this.parameterFacePreparation;
  }

  async setParameterFace(active) {
    const generation = ++this.parameterFaceGeneration;
    if (!active) {
      this.parameterFaceRequested = false;
      this.syncParameterFace();
      return false;
    }
    this.ensureParameterPlayer();
    await this.prepareParameterFaceAdapter();
    if (generation !== this.parameterFaceGeneration) return false;
    this.parameterFaceRequested = true;
    this.syncParameterFace();
    return this.parameterFaceActive;
  }

  syncParameterFace(poseHasFace = false) {
    this.parameterFaceForPose = poseHasFace;
    const adapter = this.parameterFaceAdapter;
    const active = Boolean(adapter && (this.parameterFaceRequested || poseHasFace));
    if (active === this.parameterFaceActive) return;
    this.parameterFaceActive = active;
    const player = this.parameterPlayer;
    this.setExternalExpressionDriver(active ? {
      beginFrame: () => adapter.restore(),
      update: delta => adapter.apply(player.parameters, { time: player.time, delta, eyeOpen: player.eyeOpen }),
    } : null);
  }

  async getLive2DPoseData() {
    if (!this.root || !this.parameterRuntime) return { params: [], parts: [] };
    const generation = this.generation;
    const player = this.ensureParameterPlayer();
    await this.prepareParameterFaceAdapter();
    if (generation !== this.generation) return { params: [], parts: [] };
    const params = Object.entries({
      ...bodyCalibration.ranges,
      ...this.parameterFaceAdapter?.poseParameterRanges,
    }).map(([id, range]) => ({
      id, name: id,
      ...range,
      ...(id === 'PARAM_EYE_L_OPEN' || id === 'PARAM_EYE_R_OPEN' ? player.store.ranges[id] : null),
      value: player.parameters[id],
    }));
    return { params, parts: [] };
  }

  setLive2DPoseParameters(to, from = null, mix = 1) {
    if (!to) {
      this.parameterPose = null;
      return;
    }
    const previous = this.parameterPose;
    const transitioning = mix < 1;
    if (previous?.to === to && previous.from === from && previous.transitioning === transitioning) {
      previous.mix = mix;
    } else {
      const ids = [...new Set([...Object.keys(transitioning ? from ?? {} : {}), ...Object.keys(to)])];
      this.parameterPose = { to, from, mix, transitioning, ids,
        hasBody: ids.some(id => Object.hasOwn(bodyCalibration.ranges, id)) };
    }
    this.ensureParameterPlayer();
    // Body-only poses use the fixed Humanoid mapping without loading a face adapter.
    if (this.parameterPose.ids.some(id => !Object.hasOwn(bodyCalibration.ranges, id))) {
      return this.prepareParameterFaceAdapter();
    }
  }

  async selectParameterExpression(entry, url) {
    const generation = ++this.parameterExpressionGeneration;
    const root = this.root;
    const player = this.ensureParameterPlayer();
    let json = null;
    if (entry) {
      try {
        const response = await this.fetchResource(url);
        if (!response.ok) throw new Error(`${response.status} ${url}`);
        json = await response.json();
        for (const key of ['fade_in', 'fade_out']) {
          if (entry.component?.[key] !== undefined) json[key] = entry.component[key];
        }
      } catch (error) {
        if (generation !== this.parameterExpressionGeneration || root !== this.root) return;
        throw error;
      }
    }
    if (generation !== this.parameterExpressionGeneration || root !== this.root) return;
    player.setExpression(json);
  }

  async selectParameterMotion(entry, url) {
    const generation = ++this.motionGeneration;
    const root = this.root;
    if (!root) return;
    this.pendingMotion = null;
    let parameterText;
    try {
      const response = await this.fetchResource(url);
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      parameterText = await response.text();
    } catch (error) {
      if (generation !== this.motionGeneration || root !== this.root) return;
      throw error;
    }
    if (generation !== this.motionGeneration || root !== this.root) return;
    this.ensureParameterPlayer();
    this.pendingMotion = { generation, root, parameterText, entry };
  }

  setParameterBlink(value) { this.ensureParameterPlayer().blink = value; }
  setParameterSpeech(value) { this.ensureParameterPlayer().speech = value; }

  setPhysicsEnabled(enabled) {
    this.physicsEnabled = Boolean(enabled);
    this.physics?.setEnabled(this.physicsEnabled);
  }

  setShadersEnabled(enabled) {
    this.shadersEnabled = Boolean(enabled);
    if (this.root) shaders.setParameterizedRenderingEnabled(this.root, this.shadersEnabled);
  }

  setExpression(selection) {
    if (!this.face) return false;
    if (selection == null) {
      selection = this.faceDefinition.defaultExpression;
      if (!selection) {
        selection = {};
        for (const group of this.face.getCapabilities().groups) {
          if (group.type === 'eye') selection.eye = group.states[0];
          else if (group.type === 'face') selection.face = group.states[0];
        }
      }
    }
    this.face.setExpression(selection);
    this.expressionName = this.face.getCapabilities().selections;
    return true;
  }

  setBlink(value) { this.face?.setBlink(value); }
  setSpeech(value) { this.face?.setSpeech(value); }
  setFaceActive(active) {
    if (typeof active !== "boolean") throw new Error("active 必须是 boolean");
    this.faceActiveRequested = active;
    this.syncFaceActivity();
  }

  syncFaceActivity() {
    const motionOwnsFace = this.motion?.hasActiveGroupMorphTargets?.(this.faceMorphKeys) ?? false;
    this.face?.setActive(this.faceActiveRequested && !this.externalExpressionDriver && !motionOwnsFace);
  }

  // An external driver owns only its bound properties, not the character's
  // animation loop. beginFrame restores the previous underlay; update captures
  // the new animated underlay before writing. Release precedes resource disposal.
  setExternalExpressionDriver(driver) {
    if (driver !== null && (typeof driver?.beginFrame !== "function"
        || typeof driver?.update !== "function")) {
      throw new Error("外部表情驱动必须提供 beginFrame 和 update");
    }
    if (driver === this.externalExpressionDriver) return;
    const previous = this.externalExpressionDriver;
    this.externalExpressionDriver = null;
    if (previous) {
      try {
        previous.beginFrame();
      } finally {
        try { previous.dispose?.(); }
        finally { this.syncFaceActivity(); }
      }
    }
    if (!driver) return;
    this.externalExpressionDriver = driver;
    this.syncFaceActivity();
  }

  rememberFace() {
    if (!this.face) return;
    this.rememberedFace = {
      selections: this.face.getCapabilities().selections,
      expression: this.expressionName,
      blink: this.face.blink,
      speech: this.face.speech,
    };
  }

  clear({ rememberFace = true } = {}) {
    this.generation += 1;
    this.motionGeneration += 1;
    this.parameterFaceGeneration += 1;
    this.parameterExpressionGeneration += 1;
    this.focusAdapterGeneration += 1;
    let resourceFailure;
    const cleanup = operation => {
      try { operation(); } catch (error) { resourceFailure ??= error; }
    };
    cleanup(() => this.focus.restore()); this.focus.targets = [];
    cleanup(() => this.focusAdapter?.dispose()); this.focusAdapter = null;
    if (rememberFace) cleanup(() => this.rememberFace());
    cleanup(() => this.setExternalExpressionDriver(null));
    this.parameterFaceActive = false;
    this.parameterFaceRequested = false;
    this.parameterFaceForPose = false;
    cleanup(() => this.parameterFaceAdapter?.dispose());
    this.parameterFaceAdapter = null;
    this.parameterFacePreparation = null;
    this.parameterPose = null;
    cleanup(() => this.parameterPoseBody?.restore()); this.parameterPoseBody = null;
    cleanup(() => this.parameterBody?.restore()); this.parameterBody = null;
    cleanup(() => this.parameterPlayer?.dispose()); this.parameterPlayer = null;
    this.parts = [];
    cleanup(() => this.physics?.destroy());
    this.physics = null;
    cleanup(() => this.behaviors?.setMotion(null));
    cleanup(() => this.motion?.dispose());
    this.motion = null;
    this.motionInfo = null;
    this.pendingMotion = null;
    cleanup(() => this.behaviors?.destroy());
    this.behaviors = null;
    this.idlePose = null;
    this.face = null;
    this.faceActiveRequested = true;
    this.faceMorphKeys = new Set();
    this.faceDefinition = null;
    this.expressionControllers = [];
    this.expressionName = "";
    for (const resource of [this.renderProfileScope, this.shaderScope, this.modelResources]) {
      cleanup(() => resource?.dispose());
    }
    this.renderProfileScope = null;
    this.shaderScope = null;
    this.modelResources = null;
    if (this.root) this.scene.remove(this.root);
    this.root = null;
    this.config = null;
    this.motionGroup = null;
    this.elapsedTime = 0;
    this.frameDelta = 0;
    if (resourceFailure) throw resourceFailure;
  }

  async load(entries, packagesRoot) {
    const integrated = entries.length === 1 && entries[0]?.component.role === "integrated";
    const composed = entries.length === 2 && entries[0]?.component.role === "head"
      && entries[1]?.component.role === "body";
    if (!integrated && !composed) throw new Error("角色必须是一体化模型或同组 head + body");
    if (composed && (!entries[0].group || entries[0].group !== entries[1].group)) {
      throw new Error(`组合资源 group 不兼容：${entries[0].group || "<empty>"} / ${entries[1].group || "<empty>"}`);
    }
    if (composed && entries[0].component.renderProfile !== entries[1].component.renderProfile) {
      throw new Error('组合资源 renderProfile 不兼容');
    }
    this.clear();
    const generation = this.generation;
    const modelResources = new CharacterResourceOwner();
    const loadPromise = Promise.all(entries.map(async (entry) => {
      const basePath = `${packagesRoot}${entry.basePath.replace(/\/?$/, "/")}`;
      const modelUrl = URL.canParse(basePath)
        ? new URL(entry.component.model, basePath).href : `${basePath}${entry.component.model}`;
      const gltf = await this.loader.loadAsync(modelUrl);
      modelResources.capture(gltf.scene);
      registerExpressionNodes(gltf);
      return { role: entry.component.role, component: entry.component, gltf,
        root: gltf.scene, nodesByName: indexNodesByName(gltf.scene) };
    }));
    let parts;
    try {
      parts = await loadPromise;
    } catch (error) {
      modelResources.dispose();
      if (generation !== this.generation) return null;
      throw error;
    }
    if (generation !== this.generation) { modelResources.dispose(); return null; }
    const result = this.commitQueue.then(async () => {
      if (generation !== this.generation) { modelResources.dispose(); return null; }
      const body = integrated ? parts[0] : parts[1];
      const root = body.root;
      let composition;
      let manager;
      let physics;
      let shaderScope;
      let renderProfileScope;
      let committed = false;
      try {
        // Composition moves head meshes into the body tree. Keep each
        // original mesh's parser ownership before that move: texture indices
        // are local to its GLB, even after both parts share one skeleton.
        const shaderMeshOwners = new Map();
        parts.forEach((part, index) => {
          part.root.traverse(node => { if (node.isMesh) shaderMeshOwners.set(node, index); });
        });
        if (composed) {
          composition = composeHumanoidHeadBody(root, parts[0].root);
          parts[0].nodeBindings = composition.nodeBindings;
        }
        manager = new BehaviorManager({
          registry: this.resourcePackages.behaviors, parts,
          humanoidScale: body.component.humanoidScale,
          context: { THREE, renderer: this.renderer, scene: this.scene, camera: this.camera, root },
        });
        await manager.initialize();
        physics = await createModelPhysics(root, parts, { meshClothEnabled: this.meshClothEnabled });
        physics.setEnabled(this.physicsEnabled);
        if (generation !== this.generation) return null;
        shaderScope = shaders.createShaderRuntimeScope(this.renderer, this.resourcePackages.shaders);
        this.shaderScope = shaderScope;
        // Behavior initialization can add, remove or reparent meshes. Discover
        // the surviving trees now; keep original parser ownership for loaded
        // meshes, while new helpers retain the historical part-root parser.
        // A detached part root can still own helpers, and nested roots must
        // never cause the same mesh to be initialized twice.
        const shaderMeshes = parts.map(() => []), visitedShaderMeshes = new Set();
        parts.forEach((part, index) => {
          part.root.traverse(node => {
            if (!node.isMesh || visitedShaderMeshes.has(node)) return;
            visitedShaderMeshes.add(node);
            shaderMeshes[shaderMeshOwners.get(node) ?? index].push(node);
          });
        });
        for (const [index, part] of parts.entries()) {
          await shaderScope.applyCustomShaders(part.gltf, {
            traverse(visitor) { for (const mesh of shaderMeshes[index]) visitor(mesh); },
          });
          if (generation !== this.generation) return null;
        }
        if (body.component.renderProfile !== undefined) {
          const factory = await this.resourcePackages.renderProfiles.load(body.component.renderProfile, this.resourcePackages.shaders);
          if (generation !== this.generation) return null;
          const profile = factory({ THREE, renderer: this.renderer, createPassMaterial: shaderScope.createPassMaterial, parts });
          try { renderProfileScope = createRenderProfileScope(profile, this.renderer); }
          catch (error) { profile?.destroy?.(); throw error; }
          await renderProfileScope.attach(root);
          if (generation !== this.generation) return null;
        }
        // Three caches a SkinnedMesh's bounds from one pose; skeletal motion
        // does not update them. Small parts can otherwise vanish while their
        // deformed vertices are still on screen. Include shader-created passes
        // and avoid a full CPU skinning scan every frame just for culling.
        root.traverse((node) => {
          if (node.isSkinnedMesh) node.frustumCulled = false;
        });
        shaders.setParameterizedRenderingEnabled(root, this.shadersEnabled);
        const config = { ...body.component, humanoidScale: manager.humanoidScale };
        const faceDefinition = integrated ? body.component : parts[0].component;
        const controllers = parts.filter((part) => part.component.morphPoses).map((part) => {
          const controller = new ExpressionController(root, part.component, part.gltf);
          manager.setExpressionController(part.role, controller);
          return { role: part.role, controller };
        });
        const face = controllers.find((item) => item.role === "head" || item.role === "integrated")?.controller;
        this.root = root;
        this.renderProfileScope = renderProfileScope ?? null;
        this.focus.bind(root);
        this.modelResources = modelResources;
        this.parts = parts;
        this.config = config;
        this.faceDefinition = faceDefinition;
        this.face = face;
        this.faceMorphKeys = new Set(face
          ? [...face.poseBindings.values()].flatMap((bindings) => [...bindings.keys()])
          : []);
        this.expressionControllers = controllers;
        this.behaviors = manager;
        this.physics = physics;
        this.motionGroup = integrated || entries[0].motionGroup === entries[1].motionGroup
          ? body.component.motionGroup ?? entries[entries.length - 1].motionGroup
          : undefined;
        this.idlePose = config.idlePose ? new IdlePose(root, config.humanoidScale, config.idlePose) : null;
        this.scene.add(root);
        this.initializeFace();
        committed = true;
        let meshes = 0, bones = 0;
        root.traverse((node) => { if (node.isMesh) meshes++; if (node.isBone) bones++; });
        return { root, config, faceDefinition, meshes, bones,
          behaviorDiagnostics: manager.diagnostics.length, composition };
      } finally {
        if (!committed) {
          if (this.root === root) {
            this.scene.remove(root);
            this.root = null;
            this.config = null;
            this.motionGroup = null;
            this.faceDefinition = null;
            this.face = null;
            this.faceMorphKeys = new Set();
            this.expressionControllers = [];
            this.idlePose = null;
            this.behaviors = null;
            this.physics = null;
          }
          let cleanupFailure;
          for (const resource of [physics, manager, renderProfileScope, shaderScope, modelResources]) {
            try {
              if (resource?.dispose) resource.dispose();
              else resource?.destroy();
            } catch (error) { cleanupFailure ??= error; }
          }
          if (this.renderProfileScope === renderProfileScope) this.renderProfileScope = null;
          if (this.shaderScope === shaderScope) this.shaderScope = null;
          if (this.modelResources === modelResources) this.modelResources = null;
          if (cleanupFailure) throw cleanupFailure;
        }
      }
    });
    this.commitQueue = result.catch(() => undefined);
    try {
      return await result;
    } catch (error) {
      if (generation !== this.generation) return null;
      throw error;
    }
  }

  initializeFace() {
    if (!this.face) return;
    const definition = this.faceDefinition;
    if (definition.defaultExpression) this.setExpression(definition.defaultExpression);
    if (!this.rememberedFace) return;
    const groups = this.face.getCapabilities().groups;
    const next = { ...this.face.getCapabilities().selections };
    for (const group of groups) {
      for (const slot of group.type === 'face' ? ['face'] : group.type === 'eye' ? ['eye'] : ['closed', 'open']) {
        const previous = this.rememberedFace.selections[slot];
        if (group.states.includes(previous)) next[slot] = previous;
      }
    }
    this.face.setExpression(next, 0);
    this.face.setBlink(this.rememberedFace.blink);
    this.face.setSpeech(this.rememberedFace.speech);
    this.expressionName = this.face.getCapabilities().selections;
  }

  async selectMotion(entry, url) {
    const generation = ++this.motionGeneration;
    if (!entry) {
      this.pendingMotion = { generation };
      return;
    }
    const root = this.root;
    if (!root) return;
    // Keep the old pose until the payload arrives, including uncached motions.
    this.pendingMotion = null;
    let payload;
    try {
      payload = await fetchMotionPayload(url, this.fetchResource);
    } catch (error) {
      if (generation !== this.motionGeneration || root !== this.root) return;
      throw error;
    }
    if (generation !== this.motionGeneration || root !== this.root) return;
    validateMotionPayload(payload, url);
    this.pendingMotion = { generation, root, payload, entry };
  }

  applyPendingMotion() {
    const change = this.pendingMotion;
    if (!change) return null;
    this.pendingMotion = null;
    if (change.generation !== this.motionGeneration || (change.root && change.root !== this.root)) return null;
    this.behaviors?.setMotion(null);
    this.motion?.dispose();
    this.motion = null;
    this.parameterPoseBody?.restore(); this.parameterPoseBody = null;
    this.parameterBody?.restore(); this.parameterBody = null;
    this.parameterPlayer?.setMotion(null);
    if (change.parameterText === undefined) this.parameterPlayer?.resetMotionParameters();
    this.idlePose?.restore();
    // Initialized cloth already owns its solver; align to the new pose and
    // recover contacts while retaining the bone settling budget.
    this.physics?.reset(30, this.physics.needsReset ? 30 : 2);
    if (change.parameterText !== undefined) {
      this.parameterPlayer.setMotion(change.parameterText, change.entry.component);
      this.parameterBody = new ParameterBodyPose(this.root, this.config.humanoidScale);
      this.motionInfo = { name: change.entry.name, parameterMotion: true };
      return { playing: true, ...this.motionInfo, canStop: true };
    }
    if (!change.payload) {
      this.motionInfo = null;
      return { playing: false };
    }
    this.motion = new MotionPlayer(this.root, this.config.humanoidScale, change.payload,
      this.motionGroup, change.entry.motionGroup);
    this.behaviors.setMotion(this.motion, change.entry.component);
    this.motionInfo = { name: change.entry.name,
      groupTracks: this.motion.groupTrackDeclaredCount,
      resolvedGroupTracks: this.motion.groupTrackResolvedCount };
    return { playing: true, ...this.motionInfo, canStop: this.canStopMotion };
  }

  stopMotion() {
    if (this.parameterBody) { this.pendingMotion = { generation: ++this.motionGeneration }; return true; }
    return this.motion?.command("stop") ?? false;
  }

  evaluatePose(step) {
    this.elapsedTime += step;
    this.focusAdapter?.restore();
    this.focus.restore();
    this.focus.update(step);
    this.externalExpressionDriver?.beginFrame();
    for (const { controller } of this.expressionControllers) controller.beginFrame();
    this.behaviors?.beforeMotion(step, this.elapsedTime);
    const motionChange = this.applyPendingMotion();
    this.parameterPlayer?.update(step);
    const pose = this.motion ? null : this.parameterPose;
    const faceRanges = this.parameterFaceAdapter?.poseParameterRanges;
    const poseHasFace = Boolean(faceRanges && pose?.ids.some(id => Object.hasOwn(faceRanges, id)));
    if (poseHasFace !== this.parameterFaceForPose) this.syncParameterFace(poseHasFace);
    if (!this.parameterBody && pose?.hasBody) {
      if (!this.parameterPoseBody) {
        this.idlePose?.restore();
        this.parameterPoseBody = new ParameterBodyPose(this.root, this.config.humanoidScale);
      }
    } else if (this.parameterPoseBody) {
      this.parameterPoseBody.restore();
      this.parameterPoseBody = null;
    }
    const body = this.parameterBody ?? this.parameterPoseBody;
    if (this.parameterPlayer && (this.parameterFaceActive || body)) {
      const parameters = this.parameterPlayer.parameters;
      this.parameterPlayer.parameters = { ...parameters,
        ...(this.parameterFaceActive ? {
          PARAM_EYE_BALL_X: THREE.MathUtils.clamp((parameters.PARAM_EYE_BALL_X ?? 0) + this.focus.x, -1, 1),
          PARAM_EYE_BALL_Y: THREE.MathUtils.clamp((parameters.PARAM_EYE_BALL_Y ?? 0) + this.focus.y, -1, 1),
        } : {}),
        ...(body ? {
          PARAM_ANGLE_X: (parameters.PARAM_ANGLE_X ?? 0) + 30 * this.focus.x,
          PARAM_ANGLE_Y: (parameters.PARAM_ANGLE_Y ?? 0) + 30 * this.focus.y,
          PARAM_ANGLE_Z: (parameters.PARAM_ANGLE_Z ?? 0) - 30 * this.focus.x * this.focus.y,
          PARAM_BODY_ANGLE_X: (parameters.PARAM_BODY_ANGLE_X ?? 0) + 10 * this.focus.x,
        } : {}),
      };
      // Cubism 2 adds sway after focus and sets breath on the temporary frame.
      if (this.parameterBody && this.live2dNaturalMotion) {
        const frame = this.parameterPlayer.parameters;
        const phase = this.elapsedTime * 2 * Math.PI;
        if (this.live2dNaturalMotion === 'breathAndSway') {
          frame.PARAM_ANGLE_X += 7.5 * Math.sin(phase / 6.5345);
          frame.PARAM_ANGLE_Y += 4 * Math.sin(phase / 3.5345);
          frame.PARAM_ANGLE_Z += 5 * Math.sin(phase / 5.5345);
          frame.PARAM_BODY_ANGLE_X += 2 * Math.sin(phase / 15.5345);
        }
        frame.PARAM_BREATH = .5 + .5 * Math.sin(phase / 3.2345);
      }
      if (pose) this.parameterPlayer.applyPose(pose, faceRanges, bodyCalibration.ranges);
    }
    this.motion?.update(step);
    this.syncFaceActivity();
    if (body) body.applyParameters(this.parameterPlayer.parameters);
    else if (!this.motion) this.idlePose?.apply();
    for (const { controller } of this.expressionControllers) controller.update(step);
    this.behaviors?.afterMotion();
    this.externalExpressionDriver?.update(step);
    if (!body) this.focus.apply();
    return motionChange;
  }

  update(delta, sampleWind) {
    this.frameDelta = delta;
    let motionChange = null;
    if (sampleWind) this.camera.updateWorldMatrix(true, false);
    const animate = (step, remaining = 0) => {
      motionChange = this.evaluatePose(step) ?? motionChange;
      const sample = sampleWind?.(remaining);
      if (sample) {
        const wind = this.worldWind ??= { right: new THREE.Vector3(), up: new THREE.Vector3() };
        wind.right.set(sample.rightX, sample.rightY, 0).transformDirection(this.camera.matrixWorld);
        wind.up.set(sample.upX, sample.upY, 0).transformDirection(this.camera.matrixWorld);
        wind.hair = sample.hair;
        wind.cloth = sample.cloth;
        wind.accessory = sample.accessory;
        wind.lift = sample.lift;
        this.physics?.setWind(wind);
      } else if (this.worldWind) this.physics?.setWind(null);
    };
    if (this.physics) this.physics.advance(delta, animate, () => {
      this.behaviors?.afterPhysics(); this.applyFocusEyes();
    });
    else {
      animate(delta);
      this.behaviors?.afterPhysics();
      this.applyFocusEyes();
    }
    return motionChange;
  }

  prepareFrame() {
    this.frameDelta = 0;
    if (this.worldWind) this.physics?.setWind(null);
    // Evaluate exactly one zero-time tick without consuming the fixed-step
    // accumulator. update(0) retains the solver's normal initial settling.
    this.physics?.beforeAnimation();
    const change = this.evaluatePose(0);
    this.physics?.update(0);
    this.behaviors?.afterPhysics();
    this.applyFocusEyes();
    this.physics?.syncPose();
    return change;
  }

  async prepareRenderResources() {
    await this.renderProfileScope?.prepare(this.scene, this.camera, this.elapsedTime, this.frameDelta);
  }

  render() {
    this.shaderScope?.tick(this.scene, this.camera);
    if (this.shadersEnabled && this.renderProfileScope) {
      this.renderProfileScope.render(this.scene, this.camera, this.elapsedTime, this.frameDelta);
    } else this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    try { this.clear({ rememberFace: false }); }
    finally { this.ownedLoader?.dispose(); }
  }
}
