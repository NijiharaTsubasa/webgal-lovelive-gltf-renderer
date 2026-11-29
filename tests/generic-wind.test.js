import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { createModelPhysics } from "../src/model-physics.js";
import { bindGenericSpringWind } from "../src/generic-wind.js";

const STEP = 1 / 60;
const NO_ANIMATION = () => {};

function mesh(root, name, bones, vertexBones, index = [0, 1, 2, 2, 1, 3]) {
  const geometry = new THREE.BufferGeometry();
  geometry.setIndex(index);
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, .2, 0, 0, 0, -.2, 0, .2, -.2, 0], 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  const joints = [], weights = [];
  for (const entries of vertexBones) {
    joints.push(...entries.map(([bone]) => bones.indexOf(bone)), ...new Array(4 - entries.length).fill(0));
    weights.push(...entries.map(([, weight]) => weight), ...new Array(4 - entries.length).fill(0));
  }
  geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(joints, 4));
  geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(weights, 4));
  const result = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial({ name: "Shared fabric" }));
  result.name = name;
  root.add(result); root.updateMatrixWorld(true);
  result.bind(new THREE.Skeleton(bones));
  return result;
}

function bone(root, name) {
  const result = new THREE.Bone();
  result.name = name;
  root.add(result);
  return result;
}

function wind(overrides) {
  return { right: new THREE.Vector3(0, 0, 1), up: new THREE.Vector3(1, 0, 0), hair: 0, cloth: 0, accessory: 0, lift: 0, ...overrides };
}

test("subdivided fabric shares a bend across its joints, including branches and unanimated spacers", () => {
  const root = new THREE.Group();
  const first = bone(root, "SkirtRoot"), second = bone(bone(first, "spacer"), "SkirtMiddle");
  const last = bone(second, "SkirtTip"), branch = bone(first, "SkirtSide");
  const separate = bone(root, "SkirtSingle"), ribbon = bone(last, "RibbonTip");
  const nodes = [last, ribbon, separate, first, branch, second];
  mesh(root, "Body_Renderer", nodes, [
    [[last, 1]], [[ribbon, 1]], [[branch, 1]], [[separate, 1]],
  ]);
  for (const motionGroup of ["llas", "custom"]) {
    const bindings = bindGenericSpringWind(root, nodes.map(node => ({ node, motionGroup })));
    const gains = new Map(bindings.map(b => [b.record.node, b.gain]));
    assert.equal(gains.size, nodes.length);
    const single = gains.get(separate);
    assert.equal(gains.get(first), single / 3);
    assert.equal(gains.get(second), single / 3);
    assert.equal(gains.get(last), single / 3);
    assert.equal(gains.get(branch), single / 2);
    assert.equal(gains.get(ribbon), .65);
  }
});

test("short trim uses its whole rest length relative to the character, including under scaled roots", () => {
  const root = new THREE.Group();
  root.scale.set(2, 3, .5);
  const bow = bone(root, "Ribbon"), end = bone(bow, "RibbonTip"), cuff = bone(root, "Cuff");
  end.position.y = -.2;
  mesh(root, "Body_Renderer", [end, cuff], [[[end, 1]], [[cuff, 1]], [[end, 1]], [[cuff, 1]]]);
  const records = [bow, end, cuff].map(node => ({ node, definition: { tail: [0, node === cuff ? -.02 : -.2, 0] } }));
  const gains = new Map(bindGenericSpringWind(root, records, 1).map(b => [b.record.node, b.gain]));
  assert.equal(gains.get(bow), .65 / 2);
  assert.equal(gains.get(end), .65 / 2);
  assert.equal(gains.get(cuff), .55 * 2.5);
});

async function build(root, nodes, physics, { motionGroup = "llas", meshClothEnabled = true } = {}) {
  return createModelPhysics(root, [{ component: { name: "assembled character", motionGroup, physics }, gltf: { parser: {
    getDependencies: async () => nodes,
    json: { nodes: nodes.map((node, i) => node.isMesh ? { mesh: i } : {}) },
    associations: new Map(nodes.flatMap((node, i) => node.isMesh ? [[node, { meshes: i, primitives: 0 }]] : [])),
  } } }], { meshClothEnabled });
}

test("world wind uses drawn descendant weights, preserves the hand blend and excludes rigid geometry", async () => {
  const root = new THREE.Group();
  root.rotation.y = .5;
  const hair = bone(root, "Spring04"), hairTip = bone(hair, "tip"), cuff = bone(root, "Cuff_Dyna");
  const hand = bone(root, "LeftHand"), hem = bone(root, "Skirt_Dyna"), ribbon = bone(root, "BackRibbon_Dyna");
  const hairUnused = bone(root, "HairUnused_Dyna"), faceBound = bone(root, "HairOnFace_Dyna");
  const hairWithEarring = bone(root, "HairWithOrnament_Dyna"), earring = bone(hairWithEarring, "earring");
  const hairParts = bone(root, "HairPartsA1_Dyna"), breast = bone(root, "Breast_Dyna");
  const nodes = [hair, cuff, hem, ribbon, hairUnused, faceBound, hairWithEarring, hairParts, breast];
  const clothMix = mesh(root, "Body_Renderer", [hand, cuff, hem, ribbon, breast], [
    [[hand, 1]], [[hand, .75], [cuff, .25]], [[hem, .5], [breast, .5]], [[ribbon, 1]],
  ]);
  mesh(root, "Hair_Renderer", [hairTip, hairUnused, faceBound, hairWithEarring, hairParts], [
    [[hairTip, 1]], [[faceBound, 1]], [[hairWithEarring, .7], [hairParts, .3]], [[hairUnused, 1]],
  ], [0, 1, 2]);
  mesh(root, "Face", [faceBound], Array.from({ length: 4 }, () => [[faceBound, 1]]));
  mesh(root, "Earring", [earring], Array.from({ length: 4 }, () => [[earring, 1]]));
  const originalBreast = breast.quaternion.clone();
  const physics = { colliders: [], springs: nodes.map((_, node) => ({ node, tail: [0, -.3, 0], radius: 0,
    stiffness: .7, damping: .35, gravity: [0, 0, 0], colliders: [],
  })) };
  const sim = await build(root, nodes, physics);
  try {
    const field = wind({ hair: 1, cloth: 1, accessory: 1, lift: .45 });
    const beforeHand = clothMix.getVertexPosition(0, new THREE.Vector3());
    const beforeCuff = clothMix.getVertexPosition(1, new THREE.Vector3());
    sim.setWind(field);
    for (let i = 0; i < 12; i += 1) sim.advance(STEP, NO_ANIMATION);
    const forces = new Map(sim.records.map(({ node, joint: { settings } }) => [node, settings.gravityDir.clone().multiplyScalar(settings.gravityPower)]));
    for (const [node, expected] of [[hair, [.09, 0, .24]], [hem, [0, 0, .90]], [cuff, [0, 0, .55]], [ribbon, [0, 0, .65]]]) {
      assert.ok(forces.get(node).distanceTo(new THREE.Vector3(...expected)) < 1e-12, node.name);
    }
    for (const node of [hairUnused, faceBound, hairWithEarring, hairParts, breast]) assert.equal(forces.get(node).lengthSq(), 0, node.name);
    assert.deepEqual(clothMix.getVertexPosition(0, new THREE.Vector3()), beforeHand);
    assert.ok(clothMix.getVertexPosition(1, new THREE.Vector3()).distanceTo(beforeCuff) > .001);
    assert.ok(breast.quaternion.equals(originalBreast));
    assert.deepEqual(field.right.toArray(), [0, 0, 1]);
    assert.deepEqual(field.up.toArray(), [1, 0, 0]);

    const force = (node) => {
      const { gravityDir, gravityPower } = sim.records.find(record => record.node === node).joint.settings;
      return gravityDir.z * gravityPower;
    };
    sim.setWind(wind({ hair: .23, cloth: .17 }));
    sim.advance(STEP, NO_ANIMATION);
    const breezeHem = force(hem);
    assert.ok(Math.abs(breezeHem - .17 * .90) < 1e-12);
    assert.ok(Math.abs(force(cuff) - .17 * .55) < 1e-12);
    assert.ok(Math.abs(force(hair) - .23 * .24) < 1e-12);
    sim.setWind(wind({ cloth: -.17 }));
    sim.advance(STEP, NO_ANIMATION);
    assert.equal(force(hem), -breezeHem);

    let previous = breezeHem;
    for (const amount of [.2, .3, .4, .5, .6, .8]) {
      sim.setWind(wind({ cloth: amount }));
      sim.advance(STEP, NO_ANIMATION);
      assert.ok(force(hem) > previous, 'increasing the cloth input must keep increasing the force');
      previous = force(hem);
    }

    sim.setWind(wind({ hair: -1, cloth: -1, accessory: -1, lift: .45 }));
    for (let i = 0; i < 24; i += 1) sim.advance(STEP, NO_ANIMATION);
    const hairRecord = sim.records.find((record) => record.node === hair);
    assert.ok(hairRecord.tail.getWorldPosition(new THREE.Vector3()).z < 0);
    assert.ok(hairRecord.joint.settings.gravityDir.x > 0);
    sim.setWind(null);
    for (let i = 0; i < 180; i += 1) sim.advance(STEP, NO_ANIMATION);
    assert.equal(hairRecord.joint.settings.gravityPower, 0);
    assert.ok(clothMix.getVertexPosition(1, new THREE.Vector3()).distanceTo(beforeCuff) < 1e-7);
  } finally {
    sim.destroy();
  }
});

test("fixed steps report their time from each frame end while catch-up and disabled physics use the frame end", async () => {
  const root = new THREE.Group(), hem = bone(root, "Skirt_Dyna");
  const sim = await build(root, [hem], { colliders: [], springs: [{ node: 0, tail: [0, -.3, 0], radius: 0,
    stiffness: .7, damping: .35, gravity: [0, 0, 0], colliders: [],
  }] });
  try {
    const offsets = [];
    sim.advance(STEP * 3.5, (delta, secondsBeforeFrameEnd) => offsets.push([delta, secondsBeforeFrameEnd]));
    for (const [i, [delta, offset]] of offsets.entries()) {
      assert.equal(delta, STEP);
      assert.ok(Math.abs(offset - STEP * (2.5 - i)) < 1e-12);
    }
    assert.equal(offsets.length, 3);
    sim.advance(.12, (delta, offset) => assert.ok(delta > .12 && offset === 0));
    sim.setEnabled(false);
    sim.advance(STEP, (delta, offset) => assert.ok(delta === STEP && offset === 0));
  } finally {
    sim.destroy();
  }
});

test("a real Jolt sleeve responds to signed cloth wind while pins and a bag keep their baseline", async () => {
  const root = new THREE.Group(), arm = bone(root, "LeftLowerArm");
  const skin = Array.from({ length: 4 }, () => [[arm, 1]]);
  const sleeve = mesh(root, "sleeve_1", [arm], skin, [0, 2, 1, 2, 3, 1]);
  const bag = mesh(root, "bag_1", [arm], skin);
  const physics = { colliders: [], springs: [], cloths: [0, 1].map((node) => ({ node, primitive: 0, fixed: [0, 1],
    radius: .001, stiffness: 12, damping: .2, gravity: [0, 0, 0], colliders: [],
  })) };
  const sim = await build(root, [sleeve, bag], physics, { motionGroup: "yohane" });
  const read = (target, index) => target.getVertexPosition(index, new THREE.Vector3());
  try {
    sim.advance(STEP, NO_ANIMATION);
    const fixed = read(sleeve, 0), base = read(sleeve, 3), bagBase = read(bag, 3);
    const solver = sim.meshCloth.records[0].solver;
    const step = solver.step.bind(solver);
    let appliedGravity;
    solver.step = (input) => {
      appliedGravity = [...input.gravity];
      step(input);
    };
    for (const direction of [1, -1]) {
      sim.setWind(wind({ cloth: direction, hair: 1, accessory: 1, lift: 1 }));
      for (let i = 0; i < 40; i += 1) sim.advance(STEP, NO_ANIMATION);
      assert.deepEqual(appliedGravity, [0, 0, direction * 48]);
      const deflection = read(sleeve, 3).z - base.z;
      // The native backstop permits outward motion and prevents inward folding.
      assert.ok(direction > 0 ? deflection > .02 : Math.abs(deflection) < .001, `${direction}: ${deflection}`);
      assert.deepEqual(read(sleeve, 0), fixed);
      assert.deepEqual(read(bag, 3), bagBase);
    }
    sim.setWind(null);
    for (let i = 0; i < 180; i += 1) sim.advance(STEP, NO_ANIMATION);
    assert.ok(read(sleeve, 3).distanceTo(base) < .001);
    assert.deepEqual(read(sleeve, 0), fixed);
    assert.deepEqual(physics.cloths[0].gravity, [0, 0, 0]);
  } finally {
    sim.destroy();
  }
  const disabled = await build(root, [sleeve, bag], physics, { meshClothEnabled: false });
  try {
    disabled.setWind(wind({ cloth: 1 }));
    disabled.advance(STEP, NO_ANIMATION);
    assert.equal(disabled.meshCloth, undefined);
    assert.equal(read(sleeve, 3).z, 0);
  } finally {
    disabled.destroy();
  }
});
