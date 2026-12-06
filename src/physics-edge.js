import * as THREE from "three";

function separated(a, b, start, end, padding) {
  return Math.max(a, b) < Math.min(start, end) - padding || Math.min(a, b) > Math.max(start, end) + padding;
}

// Minimize |offset + velocity * t| - radiusDelta * t on a single round feature.
function closestParameter(offset, velocity, radiusDelta, lo, hi) {
  const speedSquared = velocity.lengthSq();
  if (speedSquared === 0 && radiusDelta === 0) return lo === 0 ? 0 : THREE.MathUtils.clamp(.5, lo, hi);
  const speed = Math.sqrt(speedSquared);
  if (radiusDelta >= speed) return hi;
  if (radiusDelta <= -speed) return lo;

  // The tangential offset at the minimum follows from setting the derivative
  // of the distance equal to the radius slope. The cross product gives its
  // perpendicular distance without subtracting nearly equal squared lengths.
  const closest = -offset.dot(velocity) / speedSquared;
  if (radiusDelta === 0) return THREE.MathUtils.clamp(closest, lo, hi);
  const crossX = offset.y * velocity.z - offset.z * velocity.y;
  const crossY = offset.z * velocity.x - offset.x * velocity.z;
  const crossZ = offset.x * velocity.y - offset.y * velocity.x;
  const crossLength = Math.sqrt(crossX * crossX + crossY * crossY + crossZ * crossZ);
  const shift = crossLength * radiusDelta / (speedSquared * Math.sqrt((speed - radiusDelta) * (speed + radiusDelta)));
  return THREE.MathUtils.clamp(closest + shift, lo, hi);
}

/** Find the deepest contact of a tapered segment using the collider query API. */
export class PhysicsEdgeContact {
  constructor() {
    this.point = new THREE.Vector3();
    this.normal = new THREE.Vector3();
    this.direction = new THREE.Vector3();
    this.start = new THREE.Vector3();
    this.end = new THREE.Vector3();
    this.axisA = new THREE.Vector3();
    this.axisB = new THREE.Vector3();
    this.relative = new THREE.Vector3();
    this.linear = new THREE.Matrix3();
    this.t = 0;
    this.distance = Infinity;
  }

  query(a, b, radiusA, radiusB, collider) {
    const { shape, collider: object } = collider;
    const type = shape.type;
    if (type === "sphere" || type === "capsule") {
      this.start.setFromMatrixPosition(object.colliderMatrix);
      if (type === "capsule") this.end.subVectors(shape.tail, shape.offset).applyMatrix4(object.colliderMatrix);
      else this.end.copy(this.start);
      const padding = shape.radius + Math.max(radiusA, radiusB);
      // Cheap conservative rejection before the continuous contact query.
      if (separated(a.x, b.x, this.start.x, this.end.x, padding)
        || separated(a.y, b.y, this.start.y, this.end.y, padding)
        || separated(a.z, b.z, this.start.z, this.end.z, padding)) {
        this.distance = Infinity;
        return this;
      }
      if (!shape.inside) return this.queryRound(a, b, radiusA, radiusB, shape, object.colliderMatrix);
    }
    const evaluate = (t) => {
      this.point.copy(a).lerp(b, t);
      return shape.calculateCollision(object.colliderMatrix, this.point,
        radiusA + (radiusB - radiusA) * t, this.normal);
    };
    let bestT = 0, best = evaluate(0);
    const middle = evaluate(.5);
    if (middle < best) { best = middle; bestT = .5; }
    const cuts = [0, 1];
    if (shape.type === "panel") {
      // Split exactly at the projected parallelogram boundaries. Outside,
      // distance to the finite convex face is convex; inside it is signed
      // plane distance. This also catches very narrow panels crossing an edge.
      this.linear.setFromMatrix4(object.colliderMatrix);
      const x = this.axisA.copy(shape.halfAxes[0]).applyMatrix3(this.linear);
      const y = this.axisB.copy(shape.halfAxes[1]).applyMatrix3(this.linear);
      const aa = x.lengthSq(), bb = y.lengthSq(), ab = x.dot(y), det = aa * bb - ab * ab;
      if (det > 0) {
        const coordinates = (p) => {
          this.relative.copy(p).sub(this.start.setFromMatrixPosition(object.colliderMatrix));
          const px = this.relative.dot(x), py = this.relative.dot(y);
          return [(px * bb - py * ab) / det, (py * aa - px * ab) / det];
        };
        const u = coordinates(a), v = coordinates(b);
        for (let i = 0; i < 2; i++) for (const bound of [-1, 1]) {
          const t = (bound - u[i]) / (v[i] - u[i]);
          if (t > 0 && t < 1) cuts.push(t);
        }
        cuts.sort((u, v) => u - v);
      }
    }
    // Plane distance is linear, so its minimum is one of the endpoints.
    if (shape.type !== "plane") {
      for (let segment = 1; segment < cuts.length; segment++) {
        let lo = cuts[segment - 1], hi = cuts[segment];
        for (const t of [lo, hi]) {
          const d = evaluate(t);
          if (d < best) { best = d; bestT = t; }
        }
        for (let i = 0; i < 24; i++) {
          const left = lo + (hi - lo) / 3, right = hi - (hi - lo) / 3;
          if (evaluate(left) <= evaluate(right)) hi = right;
          else lo = left;
        }
        const t = (lo + hi) / 2, d = evaluate(t);
        if (d < best) { best = d; bestT = t; }
      }
    }
    const end = evaluate(1);
    if (end < best) { best = end; bestT = 1; }
    this.t = bestT;
    this.distance = evaluate(bestT);
    if (type === "sphere" || type === "capsule") this.fixRoundNormal(a, b, radiusA + (radiusB - radiusA) * bestT, shape);
    return this;
  }

  queryRound(a, b, radiusA, radiusB, shape, matrix) {
    const radiusDelta = radiusB - radiusA;
    const direction = this.direction.subVectors(b, a);
    const offset = this.relative.subVectors(a, this.start);
    const axis = this.axisA.subVectors(this.end, this.start);
    const axisLengthSquared = axis.lengthSq();
    let t;
    if (axisLengthSquared === 0) {
      t = closestParameter(offset, direction, radiusDelta, 0, 1);
    } else {
      // Follow the collider axis in the edge's direction to order the two
      // end caps around the cylindrical region.
      let start = this.start, end = this.end;
      let projection = offset.dot(axis), projectionRate = direction.dot(axis);
      if (projectionRate < 0) {
        start = this.end;
        end = this.start;
        axis.negate();
        projection = axisLengthSquared - projection;
        projectionRate = -projectionRate;
      }
      const enter = projectionRate === 0 ? Number(projection <= 0) : THREE.MathUtils.clamp(-projection / projectionRate, 0, 1);
      const exit = projectionRate === 0 ? Number(projection < axisLengthSquared) : THREE.MathUtils.clamp((axisLengthSquared - projection) / projectionRate, 0, 1);
      let best = Infinity;
      if (enter > 0) {
        offset.subVectors(a, start);
        t = closestParameter(offset, direction, radiusDelta, 0, enter);
        best = this.point.copy(offset).addScaledVector(direction, t).length() - radiusDelta * t;
      }
      if (exit > enter) {
        // A cross product with the unit axis preserves transverse lengths.
        axis.multiplyScalar(1 / Math.sqrt(axisLengthSquared));
        offset.subVectors(a, start).cross(axis);
        const radialDirection = this.axisB.crossVectors(direction, axis);
        const bodyT = closestParameter(offset, radialDirection, radiusDelta, enter, exit);
        const distance = this.point.copy(offset).addScaledVector(radialDirection, bodyT).length() - radiusDelta * bodyT;
        if (distance < best) { best = distance; t = bodyT; }
      }
      if (exit < 1) {
        offset.subVectors(a, end);
        const endT = closestParameter(offset, direction, radiusDelta, exit, 1);
        const distance = this.point.copy(offset).addScaledVector(direction, endT).length() - radiusDelta * endT;
        if (distance < best) t = endT;
      }
    }
    this.t = t;
    this.point.copy(a).lerp(b, t);
    const radius = radiusA + radiusDelta * t;
    this.distance = shape.calculateCollision(matrix, this.point, radius, this.normal);
    this.fixRoundNormal(a, b, radius, shape);
    return this;
  }

  fixRoundNormal(a, b, radius, shape) {
    // At the center of a round collider either side is geometrically valid.
    // Choose a direction perpendicular to the edge, not along it.
    if (Math.abs(this.distance + shape.radius + radius) < 1e-8 * Math.max(1, shape.radius)) {
      this.direction.subVectors(b, a).normalize();
      if (Math.abs(this.normal.dot(this.direction)) > .999999) {
        const tangent = this.relative.set(Math.abs(this.direction.z) < .8 ? 0 : 1, 0, Math.abs(this.direction.z) < .8 ? 1 : 0);
        this.normal.copy(tangent).addScaledVector(this.direction, -tangent.dot(this.direction)).normalize();
        if (shape.type === "capsule") {
          tangent.subVectors(this.end, this.start).normalize().cross(this.direction);
          if (tangent.lengthSq() > 1e-12) this.normal.copy(tangent).normalize();
        }
      }
    }
  }
}
