import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { boneWindGain, collectSourceWindDraws, sourceWindPart, sourceWindVectors } from "../src/source-wind.js";

test("bone fabric retains zero and signed source influence across the calibrated range", () => {
  const cloth = influence => influence * boneWindGain("cloth", influence);
  for (const [influence, expected] of [[0, 0], [.125, 1], [.25, 2], [.5625, 3], [1, 4], [2, 8]]) {
    assert.equal(cloth(influence), expected);
    if (influence) assert.equal(cloth(-influence), -expected);
    assert.equal(boneWindGain("hair", influence), 1);
    assert.equal(boneWindGain("accessory", influence), 15);
  }
});

test("source wind uses visible indexed draw groups and positive weights on the actual drawn bones", () => {
  const root = new THREE.Group(), hair = new THREE.Bone(), hand = new THREE.Bone(), spare = new THREE.Bone();
  const unweighted = new THREE.Bone(), rigidParent = new THREE.Bone();
  root.add(hair, hand, spare, unweighted, rigidParent);
  const mesh = new THREE.SkinnedMesh(new THREE.BufferGeometry(), [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()]);
  mesh.material[0].name = "Cos_MT";
  mesh.material[1].name = "Face_MT";
  mesh.geometry.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(27), 3));
  mesh.geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute([
    0, 1, 3, 0, 0, 1, 3, 0, 0, 1, 3, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    2, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0,
  ], 4));
  mesh.geometry.setAttribute("skinWeight", new THREE.Uint8BufferAttribute([
    128, 127, 0, 0, 128, 127, 0, 0, 128, 127, 0, 0,
    255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0,
    255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0,
  ], 4, true));
  mesh.geometry.setIndex([6, 7, 8, 0, 1, 2, 3, 4, 5]);
  mesh.geometry.addGroup(0, 6, 0);
  mesh.geometry.addGroup(6, 3, 1);
  mesh.geometry.setDrawRange(3, 6);
  root.add(mesh);
  mesh.bind(new THREE.Skeleton([hair, hand, spare, unweighted]));
  const hanger = new THREE.Group();
  rigidParent.add(hanger);
  const ribbon = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
  ribbon.name = "Ribbon Renderer";
  hanger.add(ribbon);

  const shown = collectSourceWindDraws(root);
  assert.equal(sourceWindPart(["BackHair"], shown.affected.get(hair), 1), null);
  assert.equal(shown.affected.has(spare), false);
  assert.equal(shown.affected.has(unweighted), false);
  assert.deepEqual(sourceWindPart([], shown.affected.get(rigidParent), 1), { channel: "accessory", gain: .6 });

  mesh.material[1].visible = false;
  hanger.visible = false;
  const visibleOnly = collectSourceWindDraws(root);
  assert.deepEqual(sourceWindPart(["BackHair"], visibleOnly.affected.get(hair), 1), { channel: "hair", gain: .85 });
  assert.deepEqual(sourceWindPart(["RSleeve_01"], visibleOnly.affected.get(hand), .2), { channel: "cloth", gain: .2 * .85 });
  assert.equal(sourceWindPart(["Hat_01"], visibleOnly.affected.get(hair), 1), null);
  assert.equal(visibleOnly.affected.has(rigidParent), false);

  hand.name = "RightHand";
  const handMixed = collectSourceWindDraws(root);
  assert.equal(sourceWindPart(["BackHair"], handMixed.affected.get(hair), 1), null);
  assert.deepEqual(sourceWindPart(["RSleeve_01"], handMixed.affected.get(hair), 1), { channel: "cloth", gain: .85 });
  assert.equal(sourceWindPart(["RSleeve_01"], handMixed.affected.get(hand), 1), null);
});

test("source wind requires agreeing draw evidence and lets a real garment carry its attached ribbon", () => {
  const draws = (...parts) => new Set(parts.map((part) => ({ part })));
  assert.equal(sourceWindPart(["BackHair"], draws("hair", "sleeve"), 1), null);
  assert.equal(sourceWindPart([], draws("hair", null), 1), null);
  assert.equal(sourceWindPart(["BackHair"], draws("rigid"), 1), null);
  assert.deepEqual(sourceWindPart([], draws("hair"), 1), { channel: "hair", gain: .85 });
  assert.deepEqual(sourceWindPart(["Skirt"], draws("hem", "ribbon", null), 1), { channel: "cloth", gain: 1 });
  assert.deepEqual(sourceWindPart(["RibbonTie"], draws(null), .2), { channel: "accessory", gain: .12 });
});

test("source world wind inverts root and fit without applying translation and keeps lift upwards on reversal", () => {
  const fit = { R: new THREE.Quaternion().setFromEuler(new THREE.Euler(-.3, 1.2, .2)).toArray(), mirror: true, scale: 1.7 };
  const rootWorld = new THREE.Matrix4().compose(new THREE.Vector3(-4, 2, 13),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(.6, -.8, .3)), new THREE.Vector3(.5, 2, 3));
  const rotation = new THREE.Quaternion().fromArray(fit.R);
  const rootInverse = rootWorld.clone().invert();
  const rootLinear = new THREE.Matrix3().setFromMatrix4(rootWorld);
  const toWorld = (vector) => new THREE.Vector3(-vector[0], vector[1], vector[2]).applyQuaternion(rotation)
    .multiplyScalar(fit.scale).applyMatrix3(rootLinear);
  const wind = { right: new THREE.Vector3(.6, 0, -.8), up: new THREE.Vector3(0, 1, 0), hair: .9, cloth: .4, accessory: .2, lift: .5 };
  const check = (actual, wanted) => assert.ok(toWorld(actual).distanceTo(wanted.multiplyScalar(1.6)) < 1e-10);
  const positive = sourceWindVectors(wind, fit, rootInverse, 1.6);
  check(positive.hair, wind.right.clone().multiplyScalar(.9).addScaledVector(wind.up, .5));
  check(positive.cloth, wind.right.clone().multiplyScalar(.4));
  check(positive.accessory, wind.right.clone().multiplyScalar(.2));
  const negative = sourceWindVectors({ ...wind, hair: -.9 }, fit, rootInverse, 1.6);
  check(negative.hair, wind.right.clone().multiplyScalar(-.9).addScaledVector(wind.up, .5));
});
