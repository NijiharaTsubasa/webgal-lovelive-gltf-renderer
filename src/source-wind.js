import { Matrix3, Quaternion, Vector3 } from "three";
import { HUMANOID_BONE_NAMES } from "./skeleton-composer.js";

// Source names identify candidate parts. A candidate must still contribute to an actual draw.
function partForName(name) {
  const text = name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  if (/hair[ _-]*(pin|ribbon|acc)|headwear|head[ _-]*(flower|acc)|(?:^|[ _-])(?:hat|cap)(?:[\W_\d]|$)|earrings?|glove|collar|necklace|button|glasses|specs/.test(text)) return "rigid";
  if (/sleeve|cuff|furisode|(?:^|[ _-])sode/.test(text)) return "sleeve";
  if (/ribbon|ribon|rlbbon|necktie|scarf|string|bowknot/.test(text)) return "ribbon";
  if (/skirt|hem|dress|bottom|hakama/.test(text)) return "hem";
  if (/hair|pony[ _-]?ta(?:il|le)|pig[ _-]?tail|twin[ _-]?tale/.test(text)) return "hair";
  if (/(?:^|[ _-])(?:face|eyes?|brows?|lashes|mouth|teeth|tongue|hands?|fingers?|skin|body)(?:\W|_|$)/.test(text)) return "protected";
  return null;
}

const sources = {
  hair: { channel: "hair", gain: .85 },
  hem: { channel: "cloth", gain: 1 },
  sleeve: { channel: "cloth", gain: .85 },
  ribbon: { channel: "accessory", gain: .6 },
};
// Host amplitude in the original solvers' acceleration units. The source
// team's own wind influence and the part profile still scale each binding.
export function boneWindGain(channel, influence) {
  if (channel === "hair") return 1;
  if (channel === "accessory") return 15;
  // Full-influence fabric already bends easily. Between .25 and 1 use a
  // square-root response to the authored influence; beyond that interval the
  // bounded gain leaves zero, the sign and proportional scaling intact.
  return 4 / Math.sqrt(Math.min(1, Math.max(.25, Math.abs(influence))));
}
export const MESH_WIND_GAIN = { hair: 1, cloth: 2.5, accessory: 6.25 };
const coreDraw = { part: "protected" };
const handBlend = { part: "handBlend" };
const handJoint = /^(Left|Right)(Hand|Thumb|Index|Middle|Ring|Little)/;

/** Collect positive skin weights on visible draw indices and visible rigid meshes below bones. */
export function collectSourceWindDraws(root) {
  const meshes = new Map();
  const affected = new Map();
  root.traverseVisible((node) => {
    const geometry = node.geometry;
    const position = geometry?.getAttribute("position");
    if (!node.isMesh || !position) return;
    const index = geometry.index;
    const joints = node.isSkinnedMesh ? geometry.getAttribute("skinIndex") : null;
    const weights = node.isSkinnedMesh ? geometry.getAttribute("skinWeight") : null;
    const count = index?.count ?? position.count;
    const start = geometry.drawRange.start;
    const end = Math.min(count, start + geometry.drawRange.count);
    const groups = Array.isArray(node.material) ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
    const meshDraws = [];
    for (const group of groups) {
      const material = Array.isArray(node.material) ? node.material[group.materialIndex] : node.material;
      if (!material?.visible || /_outline$/i.test(node.name)) continue;
      const first = Math.max(start, group.start);
      const last = Math.min(end, group.start + group.count);
      const drawCount = last - first;
      const vertices = new Set();
      for (let i = first; i < first + drawCount - drawCount % 3; i++) vertices.add(index ? index.getX(i) : i);
      if (!vertices.size) continue;
      const parts = [partForName(node.name), partForName(material.name)];
      const channels = parts.map((part) => sources[part]?.channel);
      const mixedHairAndCloth = channels.includes("hair") && channels.includes("cloth");
      const part = parts.includes("protected") || mixedHairAndCloth ? "protected" : parts.find(Boolean) ?? null;
      const row = { part, vertices };
      meshDraws.push(row);
      const bones = new Set();
      const blendedWithHand = new Set();
      if (joints && weights) {
        const palette = node.skeleton.bones;
        const isHand = palette.map(({ name }) => HUMANOID_BONE_NAMES.has(name) && handJoint.test(name));
        const weightedBones = [];
        for (const vertex of vertices) {
          weightedBones.length = 0;
          let includesHand = false;
          for (let i = 0; i < weights.itemSize; i++) {
            if (weights.getComponent(vertex, i) <= 0) continue;
            const slot = joints.getComponent(vertex, i);
            const bone = palette[slot];
            if (!bone) continue;
            bones.add(bone);
            weightedBones.push(bone);
            includesHand ||= isHand[slot];
          }
          if (includesHand) for (const bone of weightedBones) blendedWithHand.add(bone);
        }
      } else if (!node.isSkinnedMesh) bones.add(node);
      for (const bone of bones) {
        let protectedBone = false;
        for (let object = bone; object && object !== root; object = object.parent) {
          if (!affected.has(object)) affected.set(object, new Set());
          const rows = affected.get(object);
          // The source animation maps some front-hair spring bones to Jaw. Its draw still must confirm the part.
          protectedBone ||= object.name !== "Jaw" && HUMANOID_BONE_NAMES.has(object.name);
          if (protectedBone) rows.add(coreDraw);
          if (blendedWithHand.has(bone)) rows.add(handBlend);
          rows.add(row);
        }
      }
    }
    if (meshDraws.length) meshes.set(node, meshDraws);
  });
  return { meshes, affected };
}

export function sourceWindPart(names, draws, influence) {
  if (!draws?.size || !Number.isFinite(influence) || influence === 0) return null;
  const drawParts = [...new Set([...draws].map(({ part }) => part))];
  if (drawParts.includes("protected")) return null;
  const named = names.filter(Boolean).map(partForName).filter(Boolean);
  if (named.includes("protected") || named.includes("rigid")) return null;
  // With no useful source name, require a single recognized role throughout its visible draws.
  const parts = named.length ? named : drawParts.filter((part) => part !== "handBlend");
  if (parts.some((part) => !sources[part])) return null;
  const profiles = parts.map((part) => sources[part]);
  const channel = profiles[0]?.channel;
  if (!channel || profiles.some((profile) => profile.channel !== channel)) return null;
  if (drawParts.includes("handBlend") && !parts.includes("sleeve")) return null;
  const ownPart = drawParts.some((part) => sources[part]?.channel === channel || part === null);
  if (!ownPart || drawParts.some((part) => {
    const drawChannel = sources[part]?.channel;
    // A skirt (or hair) can carry a separately drawn ribbon. It still takes its own channel.
    return drawChannel && drawChannel !== channel && drawChannel !== "accessory";
  })) return null;
  return { channel, gain: influence * Math.min(...profiles.map((profile) => profile.gain)) };
}

const inverseLinear = new Matrix3();
const inverseRotation = new Quaternion();
const right = new Vector3();
const up = new Vector3();

/** Convert world acceleration to the fitted Unity space, retaining its magnitude and excluding translation. */
export function sourceWindVectors(wind, { R, mirror, scale }, rootInverse, gain) {
  if (!wind || !(wind.hair || wind.cloth || wind.accessory || wind.lift)) return null;
  inverseLinear.setFromMatrix4(rootInverse);
  inverseRotation.set(...R).invert();
  const toSource = (out, v) => {
    out.copy(v).applyMatrix3(inverseLinear).applyQuaternion(inverseRotation).multiplyScalar(gain / scale);
    if (mirror) out.x = -out.x;
  };
  toSource(right, wind.right);
  if (wind.lift) toSource(up, wind.up);
  else up.set(0, 0, 0);
  const vectors = {};
  if (wind.hair || wind.lift) vectors.hair = [right.x * wind.hair + up.x * wind.lift,
    right.y * wind.hair + up.y * wind.lift, right.z * wind.hair + up.z * wind.lift];
  if (wind.cloth) vectors.cloth = [right.x * wind.cloth, right.y * wind.cloth, right.z * wind.cloth];
  if (wind.accessory) vectors.accessory = [right.x * wind.accessory, right.y * wind.accessory, right.z * wind.accessory];
  return vectors;
}

export function sourceWindForce(vectors, part) {
  const vector = part && vectors?.[part.channel];
  return vector ? [vector[0] * part.gain, vector[1] * part.gain, vector[2] * part.gain] : null;
}
