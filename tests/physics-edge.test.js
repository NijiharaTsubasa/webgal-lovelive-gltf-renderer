import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { ModelPhysics, validatePhysics } from "../src/model-physics.js";
import { PhysicsEdgeContact } from "../src/physics-edge.js";

function fixture(shape = "sphere", scale = 1, edges = true) {
  const root = new THREE.Group(); root.scale.setScalar(scale); root.rotation.set(.2, .3, -.1);
  const bones = [-.45, .45].map((x) => { const bone = new THREE.Object3D(); bone.position.set(x, 0, 0); root.add(bone); return bone; });
  const body = new THREE.Object3D(); body.position.set(0, -1, 0); root.add(body);
  const collider = { shape, node: 2, offset: [0, 0, 0], radius: .22 };
  if (shape === "capsule") { collider.offset = [0, -.15, 0]; collider.tail = { node: 2, offset: [0, .15, 0] }; }
  const physics = { colliders: [collider], springs: bones.map((_, node) => ({ node, tail: [0, -1, 0], radius: .03,
    stiffness: 1, damping: .8, gravity: [0, 0, 0], colliders: [0] })) };
  if (edges) physics.collisionEdges = [{ springs: [0, 1], colliders: [0] }];
  const nodes = [...bones, body];
  const sim = new ModelPhysics(root, [{ physics, resolve: (i) => nodes[i] }]);
  const distance = () => {
    const [a, b] = bones.map((bone) => bone.localToWorld(new THREE.Vector3(0, -1, 0)));
    return new PhysicsEdgeContact().query(a, b, .03 * scale, .03 * scale, sim.colliders[0]).distance;
  };
  return { root, bones, physics, sim, distance };
}

test("collision edge detects middle penetration while both endpoints are clear", () => {
  for (const shape of ["sphere", "capsule"]) for (const scale of [.01, 1, 10]) {
    const original = fixture(shape, scale, false);
    original.sim.advance(0, () => {});
    assert.ok(original.distance() < -.24 * scale);
    const f = fixture(shape, scale);
    f.sim.advance(0, () => {});
    assert.ok(f.distance() > -1e-4 * scale, `${shape}/${scale}: ${f.distance()}`);
    for (const bone of f.bones) assert.ok(Math.abs(bone.localToWorld(new THREE.Vector3(0, -1, 0)).distanceTo(bone.getWorldPosition(new THREE.Vector3())) - scale) < 1e-7 * scale);
    for (let i = 0; i < 120; i++) f.sim.advance(1 / 60, () => {});
    assert.ok(f.distance() > -1e-4 * scale);
    f.sim.reset(); f.sim.advance(0, () => {});
    assert.ok(f.distance() > -1e-4 * scale);
    f.sim.beforeAnimation();
    f.bones.forEach((bone) => assert.ok(bone.quaternion.angleTo(new THREE.Quaternion()) < 1e-7));
    f.sim.destroy(); original.sim.destroy();
  }
});

test("collision edges validate component-local spring indices", () => {
  const f = fixture();
  validatePhysics(f.physics);
  for (const edge of [{ springs: [0, 0], colliders: [0] }, { springs: [0, 2], colliders: [0] },
    { springs: [0, 1], colliders: [1] }, { springs: [0], colliders: [] }]) {
    assert.throws(() => validatePhysics({ ...f.physics, collisionEdges: [edge] }));
  }
  f.sim.destroy();
});

test("symmetric center contacts choose a feasible tangent rather than stretching the edge", () => {
  const f = fixture(); f.root.rotation.set(0, 0, 0);
  f.sim.reset(); f.sim.advance(0, () => {});
  assert.ok(f.distance() > -1e-4, `${f.distance()}`);
  f.sim.destroy();
});

test("a serial spring chain settles while both its segment and tips collide", () => {
  const root = new THREE.Group();
  const upper = new THREE.Object3D(), lower = new THREE.Object3D(), collider = new THREE.Object3D();
  root.add(upper, collider);
  upper.add(lower);
  lower.position.y = -.2;
  collider.position.set(.04, -.31, .035);
  const nodes = [upper, lower, collider];
  const physics = {
    colliders: [{ node: 2, shape: "sphere", radius: .07, offset: [0, 0, 0] }],
    springs: [0, 1].map(node => ({ node, tail: [0, -.2, 0], radius: .015,
      stiffness: .16, damping: .58, gravity: [0, -.04, 0], colliders: [0] })),
    collisionEdges: [{ springs: [0, 1], colliders: [0] }],
  };
  const sim = new ModelPhysics(root, [{ physics, resolve: i => nodes[i] }]);
  const query = new PhysicsEdgeContact();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), previous = new THREE.Vector3();
  for (let frame = 0; frame < 180; frame++) {
    sim.advance(1 / 60, () => {});
    upper.localToWorld(a.set(0, -.2, 0));
    lower.localToWorld(b.set(0, -.2, 0));
    if (frame >= 150) {
      assert.ok(b.distanceTo(previous) < .00005, "the resting tip keeps moving");
      assert.ok(query.query(a, b, .015, .015, sim.colliders[0]).distance > -.0001);
    }
    previous.copy(b);
  }
  sim.destroy();
});

test("ring edges settle, survive loops, and remain inexpensive at production-sized counts", () => {
  const root = new THREE.Group(), body = new THREE.Object3D(); body.position.y = -1;
  const bones = Array.from({ length: 8 }, (_, i) => {
    const node = new THREE.Object3D(); node.position.set(.45 * Math.cos(i * Math.PI / 4), 0, .45 * Math.sin(i * Math.PI / 4));
    root.add(node); return node;
  });
  root.add(body);
  const physics = { colliders: [{ shape: "sphere", node: 8, offset: [0, 0, 0], radius: .43 }],
    springs: bones.map((_, node) => ({ node, tail: [0, -1, 0], radius: .03, stiffness: 1,
      damping: .8, gravity: [0, 0, 0], colliders: [0] })),
    collisionEdges: bones.map((_, i) => ({ springs: [i, (i + 1) % 8], colliders: [0] })) };
  const nodes = [...bones, body], sim = new ModelPhysics(root, [{ physics, resolve: (i) => nodes[i] }]);
  sim.advance(0, () => {});
  const start = performance.now();
  for (let i = 0; i < 600; i++) {
    sim.advance(1 / 60, () => { root.position.z = (i % 60) / 60; });
    for (const bone of bones) assert.ok(bone.quaternion.toArray().every(Number.isFinite));
  }
  assert.ok(performance.now() - start < 3000, "600 steps of eight edges must finish within a conservative 3-second budget");
  const query = new PhysicsEdgeContact();
  for (const edge of physics.collisionEdges) {
    const [a, b] = edge.springs.map((i) => bones[i].localToWorld(new THREE.Vector3(0, -1, 0)));
    assert.ok(query.query(a, b, .03, .03, sim.colliders[0]).distance > -.002);
  }
  sim.destroy();
});

test("post-physics pose synchronization preserves animation base and corrected particles", () => {
  const f = fixture("sphere", 1, false);
  f.sim.advance(0, () => {});
  f.bones[0].rotation.x = -.4;
  const corrected = f.bones[0].quaternion.clone();
  f.sim.syncPose();
  assert.ok(f.bones[0].quaternion.angleTo(corrected) < 1e-7);
  f.sim.beforeAnimation();
  assert.ok(f.bones[0].quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
  f.sim.update(0);
  assert.ok(f.bones[0].quaternion.angleTo(corrected) < 1e-7);
  f.sim.destroy();
});

test("post-physics hook runs per fixed step and after discontinuity without accumulating a new base", () => {
  const f = fixture("sphere", 1, false), phases = [];
  const after = () => { phases.push("post"); f.bones[0].rotation.x = -.4; };
  f.sim.advance(.05, () => { phases.push("animate"); }, after);
  assert.deepEqual(phases, ["animate", "post", "animate", "post", "animate", "post"]);
  f.sim.beforeAnimation(); assert.ok(f.bones[0].quaternion.angleTo(new THREE.Quaternion()) < 1e-7);
  phases.length = 0;
  f.sim.advance(1, () => { phases.push("animate"); }, after);
  assert.deepEqual(phases, ["animate", "post"]);
  f.sim.destroy();
});

test("tapered edges, planes, panels and collapsed edges have finite contacts", () => {
  const f = fixture();
  const query = new PhysicsEdgeContact();
  const a = new THREE.Vector3(-1, -1, 0), b = new THREE.Vector3(1, -1, 0);
  for (const shape of ["plane", "panel"]) {
    f.physics.colliders[0] = shape === "plane"
      ? { shape, node: 2, offset: [0, 0, 0], normal: [0, 0, 1] }
      : { shape, node: 2, offset: [0, 0, 0], halfAxes: [[.2, 0, 0], [0, .2, 0]] };
    const nodes = [...f.bones, f.root.children[2]];
    const sim = new ModelPhysics(f.root, [{ physics: f.physics, resolve: (i) => nodes[i] }]);
    query.query(a, b, .01, .08, sim.colliders[0]);
    assert.ok(Number.isFinite(query.distance)); assert.ok(query.normal.toArray().every(Number.isFinite));
    query.query(a, a, .01, .08, sim.colliders[0]);
    assert.ok(Number.isFinite(query.distance));
    sim.destroy();
  }
  f.sim.destroy();
});

test("tapered round queries find the deepest contact at each capsule feature", () => {
  const root = new THREE.Group(), node = new THREE.Object3D();
  root.add(node);
  root.position.set(.3, -1.5, 2);
  root.rotation.set(.8, -.3, .6);
  root.scale.setScalar(2.5);
  const physics = { springs: [], colliders: [
    { shape: "sphere", node: 0, offset: [0, 0, 0], radius: .5 },
    { shape: "capsule", node: 0, offset: [0, 0, 0], radius: .5, tail: { node: 0, offset: [2, 0, 0] } },
  ] };
  const sim = new ModelPhysics(root, [{ physics, resolve: () => node }]);
  sim.advance(0, () => {});
  const query = new PhysicsEdgeContact();
  const cases = [
    { collider: 0, from: [-1, .25, 0], to: [1, .25, 0], axisX: 0 },
    { collider: 0, from: [-1, .7, .7], to: [1, .7, .7], axisX: 0, separated: true },
    { collider: 1, from: [-.25, -1, 0], to: [-.25, 1, 0], axisX: 0 },
    { collider: 1, from: [2.25, -1, 0], to: [2.25, 1, 0], axisX: 2 },
    { collider: 1, from: [-1, -1, .2], to: [3, 1, .2] },
    { collider: 1, from: [-1, .25, 0], to: [3, .25, 0], axisX: 2 },
    { collider: 1, from: [.25, -1e-7, 4e-8], to: [1.75, 1e-7, 4e-8], radiusB: .05000006 },
  ];
  for (const { collider, from, to, axisX, separated = false, radiusB = .65 } of cases) {
    const scale = root.scale.x;
    const a = new THREE.Vector3(...from), b = new THREE.Vector3(...to);
    for (const [start, end, r0, r1] of [[a, b, .05, radiusB], [b, a, radiusB, .05]]) {
      const worldStart = root.localToWorld(start.clone()), worldEnd = root.localToWorld(end.clone());
      const contact = query.query(worldStart, worldEnd, r0 * scale, r1 * scale, sim.colliders[collider]);
      assert.ok(contact.t > 0 && contact.t < 1, `${from} → ${to}: t=${contact.t}`);
      assert.deepEqual(contact.point, worldStart.clone().lerp(worldEnd, contact.t));
      const localPoint = start.clone().lerp(end, contact.t);
      const radial = localPoint.clone().sub(new THREE.Vector3(axisX ?? localPoint.x, 0, 0));
      const distance = (radial.length() - .5 - THREE.MathUtils.lerp(r0, r1, contact.t)) * scale;
      assert.ok(Math.abs(contact.distance - distance) < 1e-12);
      assert.equal(contact.distance > 0, separated);
      // An interior minimum balances the change in axis distance against
      // the linear change in the edge radius.
      const distanceSlope = radial.clone().normalize().dot(end.clone().sub(start));
      assert.ok(Math.abs(distanceSlope - (r1 - r0)) < 1e-12);
      const normal = radial.multiplyScalar(scale).applyQuaternion(root.quaternion);
      if (!separated) normal.normalize();
      assert.ok(contact.normal.distanceTo(normal) < 1e-7);
    }
  }
  sim.destroy();
});

test("round edge queries handle a collapsed capsule, a collapsed edge, and a steep taper", () => {
  const root = new THREE.Group();
  const physics = { springs: [], colliders: [
    { shape: "capsule", node: 0, offset: [0, 0, 0], radius: .5, tail: { node: 0, offset: [0, 0, 0] } },
  ] };
  const sim = new ModelPhysics(root, [{ physics, resolve: () => root }]);
  sim.advance(0, () => {});
  const query = new PhysicsEdgeContact(), origin = new THREE.Vector3();
  const a = new THREE.Vector3(-1, 0, 0), b = new THREE.Vector3(1, 0, 0);
  const collider = sim.colliders[0];
  const center = query.query(a, b, .1, .1, collider);
  assert.equal(center.t, .5);
  assert.equal(center.distance, -.6);
  assert.ok(center.normal.distanceTo(new THREE.Vector3(0, 0, 1)) < 1e-12);

  const collapsed = query.query(origin, origin, .1, .25, collider);
  assert.equal(collapsed.t, 1);
  assert.equal(collapsed.distance, -.75);
  assert.ok(collapsed.normal.toArray().every(Number.isFinite));

  const steep = query.query(a, b, .1, 3, collider);
  assert.equal(steep.t, 1);
  assert.equal(steep.distance, -2.5);
  sim.destroy();
});

test("round edge queries distinguish tangency, clearance, and broad-phase rejection", () => {
  const root = new THREE.Group();
  const physics = { springs: [], colliders: [
    { shape: "sphere", node: 0, offset: [0, 0, 0], radius: .5 },
    { shape: "capsule", node: 0, offset: [0, -.5, 0], radius: .5, tail: { node: 0, offset: [0, .5, 0] } },
  ] };
  const sim = new ModelPhysics(root, [{ physics, resolve: () => root }]);
  sim.advance(0, () => {});
  const query = new PhysicsEdgeContact(), a = new THREE.Vector3(), b = new THREE.Vector3();
  for (const collider of sim.colliders) {
    // The edge touches at its midpoint exactly on the broad-phase boundary.
    const tangent = query.query(a.set(-1, 0, .625), b.set(1, 0, .625), .125, .125, collider);
    assert.equal(tangent.distance, 0);
    assert.equal(tangent.t, .5);
    assert.ok(tangent.normal.toArray().every(Number.isFinite));
    const clear = query.query(a.set(-1, .6, .62), b.set(1, .6, .62), .125, .125, collider);
    const axisY = collider.shape.type === "capsule" ? .5 : 0;
    assert.ok(clear.distance > 0);
    assert.ok(Math.abs(clear.distance - (Math.hypot(.6 - axisY, .62) - .625)) < 1e-12);
    const outside = query.query(a.set(-1, 1.25, 0), b.set(1, 1.25, 0), .125, .125, collider);
    assert.equal(outside.distance, Infinity);
  }
  sim.destroy();
});

test("inside round colliders keep their signed containment distance and inward normal", () => {
  const root = new THREE.Group();
  const physics = { springs: [], colliders: [
    { shape: "sphere", node: 0, offset: [0, 0, 0], radius: .5 },
    { shape: "capsule", node: 0, offset: [0, -.5, 0], radius: .5, tail: { node: 0, offset: [0, .5, 0] } },
  ] };
  const sim = new ModelPhysics(root, [{ physics, resolve: () => root }]);
  sim.advance(0, () => {});
  const query = new PhysicsEdgeContact(), a = new THREE.Vector3(), b = new THREE.Vector3();
  for (const collider of sim.colliders) {
    collider.shape.inside = true;
    const contained = query.query(a.set(.125, 0, 0), b.set(.25, 0, 0), .125, .125, collider);
    assert.equal(contained.distance, .125);
    assert.equal(contained.t, 1);
    const protruding = query.query(a, b.set(.6, 0, 0), .125, .125, collider);
    assert.equal(protruding.distance, .375 - .6);
    assert.equal(protruding.t, 1);
    assert.ok(protruding.normal.distanceTo(new THREE.Vector3(-1, 0, 0)) < 1e-12);
  }
  sim.destroy();
});

test("a narrow finite panel crossing between sample locations still collides", () => {
  const root = new THREE.Group(), bone = new THREE.Object3D(), panel = new THREE.Object3D();
  panel.position.x = .1234567; root.add(bone, panel);
  const physics = { springs: [], colliders: [{ shape: "panel", node: 1, offset: [0, 0, 0],
    halfAxes: [[.00001, 0, 0], [0, .2, 0]] }] };
  const sim = new ModelPhysics(root, [{ physics, resolve: (i) => [bone, panel][i] }]);
  const contact = new PhysicsEdgeContact().query(new THREE.Vector3(-1, 0, -.1), new THREE.Vector3(1, 0, -.1),
    .01, .01, sim.colliders[0]);
  assert.ok(contact.distance < -.1099, `${contact.distance}`);
  assert.ok(contact.normal.toArray().every(Number.isFinite));
  sim.destroy();
});
