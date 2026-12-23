/**
 * Compact, self-hosted glTF 2.0 Binary (.glb) loader built directly on vendored Three.js.
 * Zero external CDNs or third-party loader addons; supports hierarchical named rigs,
 * PBR materials (upgraded to physical clearcoat for ceramic/visor), vertex normals, UVs,
 * and deterministic geometry/material tracking for complete WebGL disposal.
 */
import * as THREE from '../vendor/three.module.min.js';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const COMPONENT_SIZE = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessorArray(gltf, binBuffer, accessorIdx) {
  const acc = gltf.accessors?.[accessorIdx];
  if (!acc) throw new Error(`Missing glTF accessor ${accessorIdx}`);
  const bv = gltf.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing glTF bufferView ${acc.bufferView}`);
  const compSize = COMPONENT_SIZE[acc.componentType];
  const itemComps = TYPE_COMPONENTS[acc.type];
  if (!compSize || !itemComps) throw new Error(`Unsupported accessor format ${acc.componentType}/${acc.type}`);
  const byteOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const length = acc.count * itemComps;
  if (byteOffset + length * compSize > binBuffer.byteLength) {
    throw new Error('glTF accessor out of BIN chunk bounds');
  }
  switch (acc.componentType) {
    case 5126: return new Float32Array(binBuffer, byteOffset, length);
    case 5125: return new Uint32Array(binBuffer, byteOffset, length);
    case 5123: return new Uint16Array(binBuffer, byteOffset, length);
    case 5121: return new Uint8Array(binBuffer, byteOffset, length);
    default: throw new Error(`Unsupported componentType ${acc.componentType}`);
  }
}

export function parseGlbArrayBuffer(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength < 20) {
    throw new Error('Invalid GLB buffer');
  }
  const view = new DataView(arrayBuffer);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLen = view.getUint32(8, true);
  if (magic !== GLB_MAGIC || version !== 2 || totalLen > arrayBuffer.byteLength) {
    throw new Error('Unsupported or corrupt GLB header');
  }

  let offset = 12;
  let gltf = null;
  let binSlice = null;

  while (offset + 8 <= totalLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > totalLen) throw new Error('Truncated GLB chunk');
    if (chunkType === CHUNK_JSON) {
      const text = new TextDecoder('utf-8').decode(new Uint8Array(arrayBuffer, offset, chunkLen));
      gltf = JSON.parse(text);
    } else if (chunkType === CHUNK_BIN) {
      binSlice = arrayBuffer.slice(offset, offset + chunkLen);
    }
    offset += chunkLen;
  }

  if (!gltf || !binSlice) throw new Error('GLB missing JSON or BIN chunk');
  return { gltf, binBuffer: binSlice };
}

export function buildThreeRigFromGlb(arrayBuffer, { visorMaterial = null } = {}) {
  const { gltf, binBuffer } = parseGlbArrayBuffer(arrayBuffer);
  const geometries = new Set();
  const materials = new Set();
  const materialsByName = new Map();
  const nodesByName = new Map();

  const threeMaterials = (gltf.materials ?? []).map((m) => {
    const name = m.name ?? '';
    if (name === 'YaraaniVisorScreen' && visorMaterial) {
      materialsByName.set(name, visorMaterial);
      return visorMaterial;
    }
    const pbr = m.pbrMetallicRoughness ?? {};
    const c = pbr.baseColorFactor ?? [1, 1, 1, 1];
    const color = new THREE.Color(c[0], c[1], c[2]);
    const transparent = m.alphaMode === 'BLEND' || c[3] < 0.999;

    let mat;
    if (name === 'YaraaniStatusGlow' || name === 'YaraaniCrestGlow') {
      mat = new THREE.MeshBasicMaterial({
        color,
        transparent,
        opacity: c[3] ?? 1.0,
      });
    } else if (name === 'YaraaniPearlCeramic' || name === 'YaraaniDeepNavy') {
      mat = new THREE.MeshPhysicalMaterial({
        color,
        metalness: pbr.metallicFactor ?? 0.1,
        roughness: pbr.roughnessFactor ?? 0.18,
        clearcoat: name === 'YaraaniDeepNavy' ? 1.0 : 0.92,
        clearcoatRoughness: name === 'YaraaniDeepNavy' ? 0.06 : 0.11,
        envMapIntensity: name === 'YaraaniDeepNavy' ? 1.15 : 0.85,
      });
    } else {
      mat = new THREE.MeshStandardMaterial({
        color,
        metalness: pbr.metallicFactor ?? 0.3,
        roughness: pbr.roughnessFactor ?? 0.3,
        envMapIntensity: 0.9,
      });
    }
    mat.name = name;
    materials.add(mat);
    if (name) materialsByName.set(name, mat);
    return mat;
  });

  const threeGeometriesByMesh = (gltf.meshes ?? []).map((meshDef) =>
    (meshDef.primitives ?? []).map((prim) => {
      const geo = new THREE.BufferGeometry();
      const pos = readAccessorArray(gltf, binBuffer, prim.attributes.POSITION);
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      if (prim.attributes.NORMAL !== undefined) {
        const nrm = readAccessorArray(gltf, binBuffer, prim.attributes.NORMAL);
        geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      }
      if (prim.attributes.TEXCOORD_0 !== undefined) {
        const uv = readAccessorArray(gltf, binBuffer, prim.attributes.TEXCOORD_0);
        geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      }
      if (prim.indices !== undefined) {
        const idx = readAccessorArray(gltf, binBuffer, prim.indices);
        geo.setIndex(new THREE.BufferAttribute(idx, 1));
      }
      if (prim.attributes.NORMAL === undefined) {
        geo.computeVertexNormals();
      }
      geometries.add(geo);
      return { geo, material: threeMaterials[prim.material ?? 0] };
    }),
  );

  function buildNode(nodeIdx) {
    const def = gltf.nodes?.[nodeIdx];
    if (!def) return new THREE.Group();
    const group = new THREE.Group();
    group.name = def.name ?? `Node_${nodeIdx}`;
    if (def.translation) group.position.set(def.translation[0], def.translation[1], def.translation[2]);
    if (def.rotation) group.quaternion.set(def.rotation[0], def.rotation[1], def.rotation[2], def.rotation[3]);
    if (def.scale) group.scale.set(def.scale[0], def.scale[1], def.scale[2]);

    if (def.mesh !== undefined) {
      const prims = threeGeometriesByMesh[def.mesh] ?? [];
      for (const { geo, material } of prims) {
        const m = new THREE.Mesh(geo, material);
        m.name = `${group.name}Mesh`;
        group.add(m);
      }
    }

    for (const childIdx of def.children ?? []) {
      group.add(buildNode(childIdx));
    }

    if (group.name) nodesByName.set(group.name, group);
    return group;
  }

  const sceneDef = gltf.scenes?.[gltf.scene ?? 0];
  const root = new THREE.Group();
  root.name = 'GlbRigRoot';
  for (const rootNodeIdx of sceneDef?.nodes ?? []) {
    root.add(buildNode(rootNodeIdx));
  }

  return { root, nodesByName, materialsByName, geometries, materials, asset: gltf.asset ?? {} };
}

export async function loadYaraaniGlb(url, { visorMaterial = null, signal, fetchImpl = globalThis.fetch } = {}) {
  const resp = await fetchImpl(url, { credentials: 'same-origin', cache: 'default', signal });
  if (!resp.ok) throw new Error(`GLB load failed: HTTP ${resp.status}`);
  const buffer = await resp.arrayBuffer();
  return buildThreeRigFromGlb(buffer, { visorMaterial });
}
