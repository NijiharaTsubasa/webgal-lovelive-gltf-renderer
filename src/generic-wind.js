import { Matrix4, Vector3 } from "three";
import { HUMANOID_BONE_NAMES } from "./skeleton-composer.js";

const hair = /hair|ponytail|pigtail/i;
const sleeve = /sleeve|cuff|furisode/i;
const hem = /skirt|hem|coat[_ -]?tail|dress|hakama|frill|robe|cloak|cape|mant(?:le)?(?:[_. ]|$)|paleo|loincloth|cardigan/i;
const ribbon = /ribbon|necktie|scarf/i;
const face = /face|eye|mouth|shadow|tongue|teeth|eyebrow/i;
const headDraw = /^head(?:$|[_. ]?\d|[_. ]?renderer)/i;
const rigidAccessory = /hair[_ -]?(?:parts|pin|clip)|ear[_ -]?(?:ring|drop)|(?:^|[_ ])ear(?:[_. ]|$)|breast|(?:^|[_ ])(?:hat|cap|bag|glove|glasses|necklace)(?:[_. ]|$)/i;
const accessoryDraw = /^(?:acce(?:ssor(?:y|ies))?|headwear)(?:[_. ]|$)/i;
const hand = /^(?:Left|Right)(?:Hand|Thumb|Index|Middle|Ring|Little)/i;
const headAccessory = /ribbon[_ -]?(?:head|parts)|hair[_ -]?ribbon|head[_ -]?ribbon/i;
const unnamedParts = /^parts/i;

function part(name) {
  if (rigidAccessory.test(name) || headAccessory.test(name)) return null;
  if (ribbon.test(name)) return "accessory";
  if (sleeve.test(name)) return "sleeve";
  if (hem.test(name)) return "hem";
  if (hair.test(name)) return "hair";
  return null;
}

function meshLabel(mesh, material) {
  const parent = mesh.parent?.name ?? "";
  const parentName = HUMANOID_BONE_NAMES.has(parent) ? "" : parent;
  const names = `${mesh.name} ${parentName}`;
  const label = material?.name ?? "";
  const meshRole = part(names);
  const role = meshRole ?? part(label);
  return {
    role, meshRole,
    body: /body|cloth/i.test(`${names} ${label}`),
    protected: face.test(names) || headDraw.test(mesh.name) || headDraw.test(parentName)
      || accessoryDraw.test(mesh.name) || accessoryDraw.test(parentName)
      || rigidAccessory.test(names) || headAccessory.test(names)
      || (!role && (face.test(label) || rigidAccessory.test(label) || headAccessory.test(label))),
  };
}

// Three draws the full range for a single material, and the range of each
// material group for an array. Ignore weights on vertices outside those draws.
function draws(mesh) {
  const { geometry, material } = mesh;
  const count = geometry?.index?.count ?? geometry?.getAttribute("position")?.count ?? 0;
  const range = geometry?.drawRange;
  if (!count || !range) return [];
  const groups = Array.isArray(material) ? geometry.groups : [{ start: 0, count }];
  return groups.flatMap((group) => {
    const drawMaterial = Array.isArray(material) ? material[group.materialIndex] : material;
    const start = Math.max(range.start, group.start);
    const end = Math.min(count, range.start + range.count, group.start + group.count);
    return drawMaterial && end > start ? [{ label: meshLabel(mesh, drawMaterial), start, end }] : [];
  });
}

/** Bind scene-wind channels once against the composed skeleton and its drawn skin. */
export function bindGenericSpringWind(root, records, referenceRadius = 0) {
  const candidates = new Map();
  for (const record of records) {
    const name = record.node.name;
    if (rigidAccessory.test(name) || headAccessory.test(name) || unnamedParts.test(name)) continue;
    candidates.set(record.node, { record, role: part(name), inferred: null, supported: false, blocked: false });
  }
  if (!candidates.size) return [];

  const byBone = new Map();
  const influences = (bone) => {
    if (!byBone.has(bone)) {
      const matches = [];
      let rigid = false;
      for (let node = bone; node; node = node.parent) {
        const candidate = candidates.get(node);
        if (candidate) matches.push({ candidate, rigid });
        if (rigidAccessory.test(node.name) || headAccessory.test(node.name)
          || HUMANOID_BONE_NAMES.has(node.name)) rigid = true;
        if (node === root) break;
      }
      byBone.set(bone, matches);
    }
    return byBone.get(bone);
  };

  root.traverse((mesh) => {
    if (HUMANOID_BONE_NAMES.has(mesh.name)) {
      for (const { candidate, rigid } of influences(mesh)) if (rigid) candidate.blocked = true;
    }
    if (!mesh.isMesh) return;
    const ranges = draws(mesh);
    if (!ranges.length) return;
    if (!mesh.isSkinnedMesh) {
      for (const { candidate } of influences(mesh)) candidate.blocked = true;
      return;
    }

    const { geometry, skeleton } = mesh;
    const joints = geometry.getAttribute("skinIndex"), weights = geometry.getAttribute("skinWeight");
    if (!joints || !weights) return;
    const palette = skeleton.bones.map(influences);
    if (!palette.some((matches) => matches.length)) return;
    const handJoints = skeleton.bones.map((bone) => hand.test(bone.name));
    for (const { label, start, end } of ranges) {
      const visited = new Set();
      for (let i = start; i < end; i += 1) {
        const vertex = geometry.index ? geometry.index.getX(i) : i;
        if (visited.has(vertex)) continue;
        visited.add(vertex);
        let handWeighted = false;
        for (let k = 0; k < 4; k += 1) {
          if (weights.getComponent(vertex, k) > 0 && handJoints[joints.getComponent(vertex, k)]) handWeighted = true;
        }
        for (let k = 0; k < 4; k += 1) {
          if (!(weights.getComponent(vertex, k) > 0)) continue;
          for (const { candidate, rigid } of palette[joints.getComponent(vertex, k)] ?? []) {
            const role = candidate.role ?? label.meshRole;
            // A cuff can blend with its wrist. Only its existing contribution
            // moves; an unrelated spring sharing hand weights stays protected.
            if (label.protected || rigid || (handWeighted && role !== "sleeve")) candidate.blocked = true;
            if (candidate.role) {
              if (role === "hair" ? label.role === "hair" : label.role === role || label.body) candidate.supported = true;
            } else {
              // With no useful joint name, every draw it reaches must agree
              // on the same isolated component. A composite body gives no evidence.
              if (!role || (candidate.inferred && candidate.inferred !== role)) candidate.blocked = true;
              candidate.inferred = role;
              candidate.supported = true;
            }
          }
        }
      }
    }
  });

  const bindings = [], fabric = new Map();
  const inverseRoot = new Matrix4().copy(root.matrixWorld).invert();
  const origin = new Vector3(), tip = new Vector3();
  for (const { record, role: namedRole, inferred, supported, blocked } of candidates.values()) {
    if (!supported || blocked) continue;
    const role = namedRole ?? inferred;
    const llas = record.motionGroup === "llas";
    const gain = { hair: llas ? 0.24 : 0.31, hem: 0.90, sleeve: 0.55, accessory: 0.65 }[role];
    const binding = { record, gain, channel: role === "hem" || role === "sleeve" ? "cloth" : role,
      lift: role === "hair" ? 0.20 : 0 };
    bindings.push(binding);
    if (role === "hair") continue;
    let length = 0;
    if (referenceRadius > 0) {
      origin.setFromMatrixPosition(record.node.matrixWorld).applyMatrix4(inverseRoot);
      tip.fromArray(record.definition.tail).applyMatrix4(record.node.matrixWorld).applyMatrix4(inverseRoot);
      length = tip.distanceTo(origin);
    }
    fabric.set(record.node, { binding, role, length, reach: length, count: 1 });
  }
  // Child joints inherit their parent's rotation. Share the bend along each
  // continuous fabric chain so subdividing a skirt strip does not multiply its swing.
  const springNodes = new Set(records.map(({ node }) => node));
  for (const [joint, end] of fabric) {
    const chain = [end];
    let reach = end.length;
    for (let node = joint.parent; node && node !== root; node = node.parent) {
      if (HUMANOID_BONE_NAMES.has(node.name)) break;
      if (!springNodes.has(node)) continue;
      const parent = fabric.get(node);
      if (parent?.role !== end.role) break;
      chain.push(parent);
      reach += parent.length;
    }
    for (const link of chain) {
      link.count = Math.max(link.count, chain.length);
      link.reach = Math.max(link.reach, reach);
    }
  }
  for (const { binding, role, count, reach } of fabric.values()) {
    binding.gain /= count;
    // A short cuff or bow has little tip travel at the same angle. Measure
    // the whole strip in character space so scaling or subdivision is neutral.
    if (role !== "hem" && reach > 0) {
      binding.gain *= Math.max(1, Math.min(2.5, .30 * referenceRadius / reach));
    }
  }
  return bindings;
}

/** Only named garment draws with an actual free simulation region take mesh wind. */
export function bindGenericClothWind(mesh, topology) {
  const free = new Set();
  let channel = null;
  for (const { label, start, end } of draws(mesh)) {
    const drawChannel = { hem: "cloth", sleeve: "cloth", accessory: "accessory" }[label.meshRole];
    for (let i = start; i < end; i += 1) {
      const vertex = mesh.geometry.index ? mesh.geometry.index.getX(i) : i;
      const mapped = topology.mapping[vertex];
      if (mapped < 0 || topology.fixed.has(mapped)) continue;
      if (label.protected || !drawChannel || (channel && channel !== drawChannel)) return null;
      channel = drawChannel;
      free.add(mapped);
    }
  }
  // The Jolt body simulates one primitive with shared constraints. Only add
  // uniform wind when all its free particles belong to the same channel.
  return free.size === topology.vertices.length - topology.fixed.size ? channel : null;
}
