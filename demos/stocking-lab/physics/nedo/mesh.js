/**
 * tinyNeDO Arbitrary Mesh & Multigrid Topology Builder
 * ====================================================
 * Converts ANY indexed triangle mesh (glTF / THREE.BufferGeometry / OBJ) or
 * volumetric tetrahedral mesh into `TinyNedoMeshData`:
 *   - Local tangent-frame 2x2 rest Dm^-1 & rest area per triangle (curved 3D safe)
 *   - Unique interior dihedral hinges + bending weights
 *   - Unique surface edges for EE self-contact
 *   - Fine 1-ring CSR adjacency (with self-loops)
 *   - Topology-agnostic 2-level V-cycle coarse cluster graph (~16 verts/cluster)
 */

/**
 * Build a balanced ~16-vertex coarse cluster partition + coarse CSR adjacency
 * on ANY mesh graph (grids, arbitrary garments, volumetric tets).
 */
export function buildCoarseGraph(numVerts, csrRowPtr, csrNeighbors, targetSize = 16) {
  const clusterId = new Uint32Array(numVerts);
  clusterId.fill(0xffffffff);
  const clusterSizes = [];
  const queue = new Int32Array(numVerts);

  for (let seed = 0; seed < numVerts; seed++) {
    if (clusterId[seed] !== 0xffffffff) continue;
    const cid = clusterSizes.length;
    let qh = 0, qt = 0;
    clusterId[seed] = cid;
    queue[qt++] = seed;
    let sz = 1;

    while (qh < qt && sz < targetSize) {
      const u = queue[qh++];
      const s = csrRowPtr[u], e = csrRowPtr[u + 1];
      for (let k = s; k < e && sz < targetSize; k++) {
        const nb = csrNeighbors[k];
        if (clusterId[nb] === 0xffffffff) {
          clusterId[nb] = cid;
          queue[qt++] = nb;
          sz++;
        }
      }
    }
    clusterSizes.push(sz);
  }

  const C = clusterSizes.length;
  const clusterInvSize = new Float32Array(C);
  for (let c = 0; c < C; c++) clusterInvSize[c] = 1.0 / Math.max(clusterSizes[c], 1);

  const coarseSets = Array.from({ length: C }, (_, c) => new Set([c]));
  for (let u = 0; u < numVerts; u++) {
    const cu = clusterId[u];
    for (let k = csrRowPtr[u]; k < csrRowPtr[u + 1]; k++) {
      const cv = clusterId[csrNeighbors[k]];
      coarseSets[cu].add(cv);
      coarseSets[cv].add(cu);
    }
  }

  const coarseRowPtr = new Uint32Array(C + 1);
  const coarseNbrList = [];
  for (let c = 0; c < C; c++) {
    coarseRowPtr[c] = coarseNbrList.length;
    const arr = Array.from(coarseSets[c]).sort((a, b) => a - b);
    for (const nb of arr) coarseNbrList.push(nb);
  }
  coarseRowPtr[C] = coarseNbrList.length;

  return {
    numClusters: C,
    clusterId,
    clusterInvSize,
    coarseRowPtr,
    coarseNeighbors: new Uint32Array(coarseNbrList),
  };
}

function buildCsrFromEdges(numVerts, adjSets) {
  const csrRowPtr = new Uint32Array(numVerts + 1);
  const csrNbrs = [];
  for (let i = 0; i < numVerts; i++) {
    csrRowPtr[i] = csrNbrs.length;
    adjSets[i].add(i);
    const arr = Array.from(adjSets[i]).sort((a, b) => a - b);
    for (const nb of arr) csrNbrs.push(nb);
  }
  csrRowPtr[numVerts] = csrNbrs.length;
  return { csrRowPtr, csrNeighbors: new Uint32Array(csrNbrs) };
}

/**
 * Convert ANY indexed triangle mesh (flat or curved 3D) into `TinyNedoMeshData`.
 *
 * @param {Float32Array|number[]} rawPositions Flat [x0,y0,z0, x1,y1,z1, ...] (length 3*N)
 * @param {Uint32Array|Uint16Array|number[]} rawIndices Flat triangle indices (length 3*F)
 * @param {object} [opts]
 * @param {number} [opts.density=0.28] Mass per m^2 (kg/m^2)
 * @param {number} [opts.kb=1.2e-4] Dihedral bending stiffness
 * @param {number} [opts.layerId=0] Layer ID for same-layer rest-pose exclusion
 * @param {Uint8Array|Float32Array|((x:number,y:number,z:number,i:number)=>boolean)} [opts.pinMask]
 * @param {number} [opts.clusterSize=16] Target vertices per V-cycle coarse cluster
 */
export function buildClothFromIndexedMesh(rawPositions, rawIndices, opts = {}) {
  const N = Math.floor(rawPositions.length / 3);
  const F = Math.floor(rawIndices.length / 3);
  const density = opts.density ?? 0.28;
  const kb = opts.kb ?? 1.2e-4;
  const layerId = opts.layerId ?? 0;
  const clusterSize = opts.clusterSize ?? 16;

  const positions = new Float32Array(N * 4);
  const restPos = new Float32Array(N * 4);
  const pinned = new Float32Array(N);
  const massAcc = new Float32Array(N);

  for (let i = 0; i < N; i++) {
    const x = rawPositions[i * 3 + 0];
    const y = rawPositions[i * 3 + 1];
    const z = rawPositions[i * 3 + 2];
    positions[i * 4 + 0] = x;
    positions[i * 4 + 1] = y;
    positions[i * 4 + 2] = z;
    restPos[i * 4 + 0] = x;
    restPos[i * 4 + 1] = y;
    restPos[i * 4 + 2] = z;
    restPos[i * 4 + 3] = layerId;
    if (typeof opts.pinMask === "function") {
      pinned[i] = opts.pinMask(x, y, z, i) ? 1.0 : 0.0;
    } else if (opts.pinMask) {
      pinned[i] = opts.pinMask[i] > 0.5 ? 1.0 : 0.0;
    }
  }

  const faces = new Uint32Array(F * 4);
  const faceDmInv = new Float32Array(F * 4);
  const faceArea = new Float32Array(F);
  const adjSets = Array.from({ length: N }, () => new Set());
  // edgeKey -> [{ opp, area, vA, vB }]
  const edgeMap = new Map();
  let edgeLenSum = 0, edgeLenCount = 0;

  for (let fi = 0; fi < F; fi++) {
    const i0 = rawIndices[fi * 3 + 0];
    const i1 = rawIndices[fi * 3 + 1];
    const i2 = rawIndices[fi * 3 + 2];
    faces[fi * 4 + 0] = i0;
    faces[fi * 4 + 1] = i1;
    faces[fi * 4 + 2] = i2;
    faces[fi * 4 + 3] = 0;

    const ax = rawPositions[i1 * 3 + 0] - rawPositions[i0 * 3 + 0];
    const ay = rawPositions[i1 * 3 + 1] - rawPositions[i0 * 3 + 1];
    const az = rawPositions[i1 * 3 + 2] - rawPositions[i0 * 3 + 2];
    const bx = rawPositions[i2 * 3 + 0] - rawPositions[i0 * 3 + 0];
    const by = rawPositions[i2 * 3 + 1] - rawPositions[i0 * 3 + 1];
    const bz = rawPositions[i2 * 3 + 2] - rawPositions[i0 * 3 + 2];

    // Local orthonormal tangent basis (e1 along edge01, e2 orthogonal in triangle plane)
    const l1 = Math.hypot(ax, ay, az);
    const invL1 = l1 > 1e-9 ? 1.0 / l1 : 0.0;
    const u1x = ax * invL1, u1y = ay * invL1, u1z = az * invL1;
    const proj = bx * u1x + by * u1y + bz * u1z;
    const rx = bx - proj * u1x, ry = by - proj * u1y, rz = bz - proj * u1z;
    const h = Math.hypot(rx, ry, rz);
    const area = 0.5 * l1 * h;
    faceArea[fi] = area;

    // Dm = [[l1, proj], [0, h]] -> Dm^-1 = [[1/l1, -proj/(l1*h)], [0, 1/h]]
    // Stored as (dm00, dm10, dm01, dm11) matching shader: f0 = a*dm.x + b*dm.y, f1 = a*dm.z + b*dm.w
    if (l1 > 1e-8 && h > 1e-8) {
      faceDmInv[fi * 4 + 0] = 1.0 / l1;
      faceDmInv[fi * 4 + 1] = 0.0;
      faceDmInv[fi * 4 + 2] = -proj / (l1 * h);
      faceDmInv[fi * 4 + 3] = 1.0 / h;
    }

    const triMass = (density * area) / 3.0;
    massAcc[i0] += triMass;
    massAcc[i1] += triMass;
    massAcc[i2] += triMass;

    const pairs = [
      [i0, i1, i2],
      [i1, i2, i0],
      [i2, i0, i1],
    ];
    for (const [u, v, opp] of pairs) {
      adjSets[u].add(v);
      adjSets[v].add(u);
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const key = lo * N + hi;
      let list = edgeMap.get(key);
      if (!list) {
        list = [];
        edgeMap.set(key, list);
        const dx = rawPositions[hi * 3 + 0] - rawPositions[lo * 3 + 0];
        const dy = rawPositions[hi * 3 + 1] - rawPositions[lo * 3 + 1];
        const dz = rawPositions[hi * 3 + 2] - rawPositions[lo * 3 + 2];
        edgeLenSum += Math.hypot(dx, dy, dz);
        edgeLenCount++;
      }
      list.push({ opp, area, lo, hi });
    }
  }

  let avgMass = 0;
  for (let i = 0; i < N; i++) avgMass += massAcc[i];
  avgMass = Math.max(avgMass / Math.max(N, 1), 1e-4);
  for (let i = 0; i < N; i++) {
    positions[i * 4 + 3] = Math.max(massAcc[i], avgMass * 0.2);
  }

  const edgesArr = [];
  const hingesArr = [];
  const hingeWArr = [];
  for (const list of edgeMap.values()) {
    const { lo, hi } = list[0];
    edgesArr.push(lo, hi);
    if (list.length === 2) {
      const e0 = list[0], e1 = list[1];
      const dx = rawPositions[hi * 3 + 0] - rawPositions[lo * 3 + 0];
      const dy = rawPositions[hi * 3 + 1] - rawPositions[lo * 3 + 1];
      const dz = rawPositions[hi * 3 + 2] - rawPositions[lo * 3 + 2];
      const elen2 = dx * dx + dy * dy + dz * dz;
      const w = kb * (3.0 * elen2) / Math.max(e0.area + e1.area, 1e-8);
      hingesArr.push(e0.opp, e1.opp, lo, hi);
      hingeWArr.push(w);
    }
  }

  const { csrRowPtr, csrNeighbors } = buildCsrFromEdges(N, adjSets);
  const coarse = buildCoarseGraph(N, csrRowPtr, csrNeighbors, clusterSize);
  const superG = buildCoarseGraph(
    coarse.numClusters,
    coarse.coarseRowPtr,
    coarse.coarseNeighbors,
    clusterSize,
  );
  const avgEdge = edgeLenCount > 0 ? edgeLenSum / edgeLenCount : 0.04;

  return {
    positions,
    restPos,
    restExclR2: (avgEdge * 2.35) ** 2,
    pinned,
    faces,
    faceDmInv,
    faceArea,
    hinges: new Uint32Array(hingesArr),
    hingeWeight: new Float32Array(hingeWArr),
    edges: new Uint32Array(edgesArr),
    csrRowPtr,
    csrNeighbors,
    clusterId: coarse.clusterId,
    clusterInvSize: coarse.clusterInvSize,
    coarseRowPtr: coarse.coarseRowPtr,
    coarseNeighbors: coarse.coarseNeighbors,
    numSupers: superG.numClusters,
    superId: superG.clusterId,
    superInvSize: superG.clusterInvSize,
    superRowPtr: superG.coarseRowPtr,
    superNeighbors: superG.coarseNeighbors,
    avgEdge,
  };
}

/**
 * Convenience builder for a rectangular cloth grid (e.g. flag, cape, drape).
 */
export function buildClothGrid(nx, ny, width, height, opts = {}) {
  const N = nx * ny;
  const rawPos = new Float32Array(N * 3);
  const origin = opts.origin ?? [0, 1.0, 0];
  const plane = opts.plane ?? "xy"; // "xy" vertical hanging or "xz" horizontal
  for (let j = 0; j < ny; j++) {
    const v = ny > 1 ? j / (ny - 1) : 0;
    for (let i = 0; i < nx; i++) {
      const u = nx > 1 ? i / (nx - 1) : 0;
      const idx = (j * nx + i) * 3;
      if (plane === "xz") {
        rawPos[idx + 0] = origin[0] + (u - 0.5) * width;
        rawPos[idx + 1] = origin[1];
        rawPos[idx + 2] = origin[2] + (v - 0.5) * height;
      } else {
        rawPos[idx + 0] = origin[0] + (u - 0.5) * width;
        rawPos[idx + 1] = origin[1] - v * height;
        rawPos[idx + 2] = origin[2];
      }
    }
  }
  const indices = new Uint32Array((nx - 1) * (ny - 1) * 6);
  let p = 0;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      indices[p++] = a; indices[p++] = c; indices[p++] = b;
      indices[p++] = b; indices[p++] = c; indices[p++] = d;
    }
  }
  return buildClothFromIndexedMesh(rawPos, indices, opts);
}

/**
 * Convert ANY volumetric tetrahedral mesh into `TinyNedoMeshData`.
 */
export function buildTetMesh(rawPositions, rawTets, opts = {}) {
  const N = Math.floor(rawPositions.length / 3);
  const T = Math.floor(rawTets.length / 4);
  const density = opts.density ?? 900.0;
  const nu = opts.poisson ?? 0.36;
  const youngFn = typeof opts.youngModulus === "function"
    ? opts.youngModulus
    : () => (opts.youngModulus ?? 5000.0);
  const layerId = opts.layerId ?? 10;

  const positions = new Float32Array(N * 4);
  const restPos = new Float32Array(N * 4);
  const pinned = new Float32Array(N);
  const massAcc = new Float32Array(N);

  for (let i = 0; i < N; i++) {
    const x = rawPositions[i * 3 + 0], y = rawPositions[i * 3 + 1], z = rawPositions[i * 3 + 2];
    positions[i * 4 + 0] = x; positions[i * 4 + 1] = y; positions[i * 4 + 2] = z;
    restPos[i * 4 + 0] = x; restPos[i * 4 + 1] = y; restPos[i * 4 + 2] = z; restPos[i * 4 + 3] = layerId;
    if (typeof opts.pinMask === "function") pinned[i] = opts.pinMask(x, y, z, i) ? 1.0 : 0.0;
    else if (opts.pinMask) pinned[i] = opts.pinMask[i] > 0.5 ? 1.0 : 0.0;
  }

  const tets = new Uint32Array(T * 4);
  const tetDmInv = new Float32Array(T * 12);
  const tetMat = new Float32Array(T * 4);
  const adjSets = Array.from({ length: N }, () => new Set());
  const faceCounts = new Map();

  for (let ti = 0; ti < T; ti++) {
    let i0 = rawTets[ti * 4 + 0], i1 = rawTets[ti * 4 + 1], i2 = rawTets[ti * 4 + 2], i3 = rawTets[ti * 4 + 3];
    const p0x = rawPositions[i0 * 3], p0y = rawPositions[i0 * 3 + 1], p0z = rawPositions[i0 * 3 + 2];
    let d1x = rawPositions[i1 * 3] - p0x, d1y = rawPositions[i1 * 3 + 1] - p0y, d1z = rawPositions[i1 * 3 + 2] - p0z;
    let d2x = rawPositions[i2 * 3] - p0x, d2y = rawPositions[i2 * 3 + 1] - p0y, d2z = rawPositions[i2 * 3 + 2] - p0z;
    let d3x = rawPositions[i3 * 3] - p0x, d3y = rawPositions[i3 * 3 + 1] - p0y, d3z = rawPositions[i3 * 3 + 2] - p0z;

    let det = d1x * (d2y * d3z - d2z * d3y) - d1y * (d2x * d3z - d2z * d3x) + d1z * (d2x * d3y - d2y * d3x);
    if (det < 0) {
      const tmp = i2; i2 = i3; i3 = tmp;
      [d2x, d3x] = [d3x, d2x]; [d2y, d3y] = [d3y, d2y]; [d2z, d3z] = [d3z, d2z];
      det = -det;
    }
    tets[ti * 4 + 0] = i0; tets[ti * 4 + 1] = i1; tets[ti * 4 + 2] = i2; tets[ti * 4 + 3] = i3;

    const vol = Math.max(det / 6.0, 1e-10);
    const invDet = 1.0 / Math.max(det, 1e-12);
    // Dm columns = (d1, d2, d3); rows of Dm^-1:
    const r0x = (d2y * d3z - d2z * d3y) * invDet, r0y = (d3x * d2z - d2x * d3z) * invDet, r0z = (d2x * d3y - d3x * d2y) * invDet;
    const r1x = (d3y * d1z - d1y * d3z) * invDet, r1y = (d1x * d3z - d3x * d1z) * invDet, r1z = (d3x * d1y - d1x * d3y) * invDet;
    const r2x = (d1y * d2z - d2y * d1z) * invDet, r2y = (d2x * d1z - d1x * d2z) * invDet, r2z = (d1x * d2y - d2x * d1y) * invDet;
    const b = ti * 12;
    tetDmInv[b + 0] = r0x; tetDmInv[b + 1] = r0y; tetDmInv[b + 2] = r0z;
    tetDmInv[b + 4] = r1x; tetDmInv[b + 5] = r1y; tetDmInv[b + 6] = r1z;
    tetDmInv[b + 8] = r2x; tetDmInv[b + 9] = r2y; tetDmInv[b + 10] = r2z;

    const cx = p0x + 0.25 * (d1x + d2x + d3x);
    const cy = p0y + 0.25 * (d1y + d2y + d3y);
    const cz = p0z + 0.25 * (d1z + d2z + d3z);
    const E = youngFn(cx, cy, cz, ti);
    const mu = E / (2.0 * (1.0 + nu));
    const lam = (E * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
    tetMat[ti * 4 + 0] = vol; tetMat[ti * 4 + 1] = mu; tetMat[ti * 4 + 2] = lam;

    const m4 = (density * vol) * 0.25;
    massAcc[i0] += m4; massAcc[i1] += m4; massAcc[i2] += m4; massAcc[i3] += m4;

    const verts = [i0, i1, i2, i3];
    for (let a = 0; a < 4; a++) for (let bb = a + 1; bb < 4; bb++) {
      adjSets[verts[a]].add(verts[bb]);
      adjSets[verts[bb]].add(verts[a]);
    }
    const bFaces = [
      [i0, i2, i1], [i0, i1, i3], [i1, i2, i3], [i0, i3, i2],
    ];
    for (const bf of bFaces) {
      const s = [...bf].sort((a, b) => a - b);
      const key = `${s[0]}_${s[1]}_${s[2]}`;
      const cur = faceCounts.get(key);
      if (cur) cur.count++;
      else faceCounts.set(key, { count: 1, tri: bf });
    }
  }

  for (let i = 0; i < N; i++) positions[i * 4 + 3] = Math.max(massAcc[i], 1e-4);

  const bTris = [];
  const edgeSet = new Set();
  const edgesArr = [];
  for (const entry of faceCounts.values()) {
    if (entry.count === 1) {
      const [a, b, c] = entry.tri;
      bTris.push(a, b, c, 0);
      for (const [u, v] of [[a, b], [b, c], [c, a]]) {
        const lo = u < v ? u : v, hi = u < v ? v : u;
        const ek = lo * N + hi;
        if (!edgeSet.has(ek)) { edgeSet.add(ek); edgesArr.push(lo, hi); }
      }
    }
  }

  const F = bTris.length / 4;
  const { csrRowPtr, csrNeighbors } = buildCsrFromEdges(N, adjSets);
  const coarse = buildCoarseGraph(N, csrRowPtr, csrNeighbors, opts.clusterSize ?? 16);
  const superG = buildCoarseGraph(
    coarse.numClusters,
    coarse.coarseRowPtr,
    coarse.coarseNeighbors,
    opts.clusterSize ?? 16,
  );

  return {
    positions,
    restPos,
    restExclR2: 0.01,
    pinned,
    faces: new Uint32Array(bTris),
    faceDmInv: new Float32Array(F * 4),
    faceArea: new Float32Array(F), // 0 => tet visual/contact boundary, no membrane energy
    hinges: new Uint32Array(0),
    hingeWeight: new Float32Array(0),
    edges: new Uint32Array(edgesArr),
    tets,
    tetDmInv,
    tetMat,
    csrRowPtr,
    csrNeighbors,
    clusterId: coarse.clusterId,
    clusterInvSize: coarse.clusterInvSize,
    coarseRowPtr: coarse.coarseRowPtr,
    coarseNeighbors: coarse.coarseNeighbors,
    numSupers: superG.numClusters,
    superId: superG.clusterId,
    superInvSize: superG.clusterInvSize,
    superRowPtr: superG.coarseRowPtr,
    superNeighbors: superG.coarseNeighbors,
  };
}

// --- IEEE 754 Float32 -> Float16 Bit Encoder (for WebGPU rgba16float 3D SDF textures) ---
const _f32View = new Float32Array(1);
const _u32View = new Uint32Array(_f32View.buffer);
export function float32ToFloat16(val) {
  _f32View[0] = val;
  const x = _u32View[0];
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 112;
  let mant = x & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - exp);
    return sign | ((mant + 0x1000) >>> 13);
  }
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | ((mant + 0x1000) >>> 13);
}

/**
 * Sample a horizontal (p=2, q=3) trefoil torus knot centerline curve.
 */
function sampleTorusKnotCurve(samples = 96, opts = {}) {
  const cy = opts.centerY ?? 0.27;
  const r0 = opts.r0 ?? 0.20;
  const r1 = opts.r1 ?? 0.075;
  const r2 = opts.r2 ?? 0.085;
  const pts = new Float32Array(samples * 3);
  for (let i = 0; i < samples; i++) {
    const t = (i / samples) * Math.PI * 2.0;
    const rad = r0 + r1 * Math.cos(3.0 * t);
    pts[i * 3 + 0] = rad * Math.cos(2.0 * t);
    pts[i * 3 + 1] = cy + r2 * Math.sin(3.0 * t);
    pts[i * 3 + 2] = rad * Math.sin(2.0 * t);
  }
  return pts;
}

/**
 * Bake a 64^3 rgba16float 3D Texture Voxel SDF for a sculpted (2,3) Torus Knot.
 * Each texel stores (nx, ny, nz, signed_dist) for O(1) hardware trilinear lookup.
 */
export function buildTorusKnotVoxelSdf(opts = {}) {
  const res = opts.res ?? 64;
  const tubeR = opts.tubeR ?? 0.052;
  const bmin = opts.bmin ?? [-0.46, 0.02, -0.46];
  const bmax = opts.bmax ?? [0.46, 0.54, 0.46];
  const samples = opts.samples ?? 96;
  const pts = sampleTorusKnotCurve(samples, opts);
  const data = new Uint16Array(res * res * res * 4);

  const sx = (bmax[0] - bmin[0]) / res;
  const sy = (bmax[1] - bmin[1]) / res;
  const sz = (bmax[2] - bmin[2]) / res;

  let out = 0;
  for (let iz = 0; iz < res; iz++) {
    const pz = bmin[2] + (iz + 0.5) * sz;
    for (let iy = 0; iy < res; iy++) {
      const py = bmin[1] + (iy + 0.5) * sy;
      for (let ix = 0; ix < res; ix++) {
        const px = bmin[0] + (ix + 0.5) * sx;
        let bestD2 = 1e9;
        let cx = 0, cy = 0, cz = 0;
        for (let m = 0; m < samples; m++) {
          const m2 = (m + 1) % samples;
          const ax = pts[m * 3 + 0], ay = pts[m * 3 + 1], az = pts[m * 3 + 2];
          const abx = pts[m2 * 3 + 0] - ax;
          const aby = pts[m2 * 3 + 1] - ay;
          const abz = pts[m2 * 3 + 2] - az;
          const ab2 = abx * abx + aby * aby + abz * abz;
          let t = ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / (ab2 + 1e-12);
          if (t < 0) t = 0; else if (t > 1) t = 1;
          const qx = ax + t * abx, qy = ay + t * aby, qz = az + t * abz;
          const dx = px - qx, dy = py - qy, dz = pz - qz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) { bestD2 = d2; cx = qx; cy = qy; cz = qz; }
        }
        const d = Math.sqrt(bestD2);
        const invD = d > 1e-6 ? 1.0 / d : 0.0;
        const nx = d > 1e-6 ? (px - cx) * invD : 0.0;
        const ny = d > 1e-6 ? (py - cy) * invD : 1.0;
        const nz = d > 1e-6 ? (pz - cz) * invD : 0.0;
        data[out++] = float32ToFloat16(nx);
        data[out++] = float32ToFloat16(ny);
        data[out++] = float32ToFloat16(nz);
        data[out++] = float32ToFloat16(d - tubeR);
      }
    }
  }
  return { res, bmin, bmax, data };
}

/**
 * Build a smooth swept triangle mesh (interleaved [x,y,z, nx,ny,nz]) matching
 * `buildTorusKnotVoxelSdf` to sub-millimeter precision for rendering.
 */
export function buildTorusKnotRenderMesh(opts = {}) {
  const segs = opts.segs ?? 128;
  const rings = opts.rings ?? 20;
  const tubeR = (opts.tubeR ?? 0.052) * 0.96;
  const pts = sampleTorusKnotCurve(segs, opts);

  const ringPts = [];
  const ringNrm = [];
  for (let i = 0; i < segs; i++) {
    const prev = (i + segs - 1) % segs;
    const next = (i + 1) % segs;
    const cx = pts[i * 3], cy = pts[i * 3 + 1], cz = pts[i * 3 + 2];
    let tx = pts[next * 3] - pts[prev * 3];
    let ty = pts[next * 3 + 1] - pts[prev * 3 + 1];
    let tz = pts[next * 3 + 2] - pts[prev * 3 + 2];
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl; ty /= tl; tz /= tl;

    // Stable Frenet/up frame along curve
    const upx = Math.abs(ty) < 0.9 ? 0 : 1, upy = Math.abs(ty) < 0.9 ? 1 : 0, upz = 0;
    let bx = ty * upz - tz * upy, by = tz * upx - tx * upz, bz = tx * upy - ty * upx;
    const bl = Math.hypot(bx, by, bz) || 1;
    bx /= bl; by /= bl; bz /= bl;
    const nx0 = by * tz - bz * ty, ny0 = bz * tx - bx * tz, nz0 = bx * ty - by * tx;

    const rp = [];
    const rn = [];
    for (let j = 0; j < rings; j++) {
      const a = (j / rings) * Math.PI * 2.0;
      const ca = Math.cos(a), sa = Math.sin(a);
      const vx = ca * nx0 + sa * bx;
      const vy = ca * ny0 + sa * by;
      const vz = ca * nz0 + sa * bz;
      rp.push([cx + tubeR * vx, cy + tubeR * vy, cz + tubeR * vz]);
      rn.push([vx, vy, vz]);
    }
    ringPts.push(rp);
    ringNrm.push(rn);
  }

  const verts = [];
  for (let i = 0; i < segs; i++) {
    const i2 = (i + 1) % segs;
    for (let j = 0; j < rings; j++) {
      const j2 = (j + 1) % rings;
      const p00 = ringPts[i][j], n00 = ringNrm[i][j];
      const p10 = ringPts[i2][j], n10 = ringNrm[i2][j];
      const p11 = ringPts[i2][j2], n11 = ringNrm[i2][j2];
      const p01 = ringPts[i][j2], n01 = ringNrm[i][j2];
      verts.push(
        ...p00, ...n00, ...p10, ...n10, ...p11, ...n11,
        ...p00, ...n00, ...p11, ...n11, ...p01, ...n01,
      );
    }
  }
  return new Float32Array(verts);
}
