// Modified mesh-building portions of tinyNeDO demo.js (Apache 2.0).
// Copyright 2026 wrong-nebula; see nedo/LICENSE and nedo/NOTICE.
// Changes: spherified anchored volumes, open wrap with a strain-controlled rest metric.
import {buildCoarseGraph} from './nedo/mesh.js';
function vec3Sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function vec3Add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function vec3Scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function vec3Dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function vec3Cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function vec3Len(a) { return Math.hypot(a[0], a[1], a[2]); }
function vec3Norm(a) { const l = vec3Len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

function eulerBasis(pitch, yaw, roll) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cr = Math.cos(roll), sr = Math.sin(roll);
  // R = Ry * Rx * Rz -> columns are local X, Y, Z axes in world space
  const r0 = [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr];
  const r1 = [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr];
  const r2 = [sy * cp, -sp, cy * cp];
  return [vec3Norm(r0), vec3Norm(r1), vec3Norm(r2)];
}

export const NX=33, NY=9, NC=NX*NY;
export function makeWrap(local=null){
const col=local?.cols??NX, row=local?.rows??NY;
const posArr=[],restArr=[],pinArr=[],metaArr=[],clusterIdArr=[],faceList=[],tetList=[],graphEdges=[];
const surfEdgeMap=new Map(); let layerCounter=1,clusterOffset=0,maxEdgeStep=.04;
const kb=.004;
const p=(i)=>posArr.slice(4*i,4*i+3);
const angMax=2.24, rx=.455, fz=.405, bz=.25;
for(let i=0;i<col;i++)for(let j=0;j<row;j++){
 const a=(2*i/(col-1)-1)*angMax,s=Math.sin(a),c=Math.cos(a),v=j/(row-1);
 const [x,y,z]=local?local.cloth(i,j):[rx*s,-.17+.235*v-.025*s*s,(c>=0?fz:bz)*c];
 posArr.push(x,y,z,0);restArr.push(x,y,z,0);
 pinArr.push(!local&&(i===0||i===col-1)?1:0);metaArr.push(0,0,0,0);
 clusterIdArr.push(Math.floor(i/4)*Math.ceil(row/4)+Math.floor(j/4));
}
clusterOffset=Math.ceil(col/4)*Math.ceil(row/4);
function tri(a,b,c){faceList.push({a,b,c,isCloth:true}); const mass=.14*vec3Len(vec3Cross(vec3Sub(p(b),p(a)),vec3Sub(p(c),p(a))))/6;for(const v of [a,b,c])posArr[4*v+3]+=mass;}
for(let i=0;i<(local?col:col-1);i++)for(let j=0;j<row-1;j++){
 const a=i*row+j,b=((i+1)%col)*row+j;if((i+j)%2) {tri(a,b,a+1);tri(b,b+1,a+1);} else {tri(a,b,b+1);tri(a,b+1,a+1);}
}
const clothF=faceList.length;
const split=[];
function body(options){
 const v0=posArr.length/4, f0=faceList.length,t0=tetList.length;
 addTetCube(options);
 split.push({v0,v1:posArr.length/4,f0,f1:faceList.length,t0,t1:tetList.length});
}
if(local)body(local.body);
else for(const side of [-1,1])body({nx:6,ny:7,nz:6,sizeX:.362,sizeY:.442,sizeZ:.354,center:[side*.190,.095,.171],density:36,E_outer:540,E_core:1150,nu:.43,tilt:[0,0,0]});
  function addTetCube({
    nx, ny, nz, sizeX, sizeY, sizeZ, center, density = 600.0,
    E_outer = 16000.0, E_core = 240000.0, nu = 0.37,
    outerColor = [0.22, 0.78, 0.64], coreColor = [0.95, 0.52, 0.25],
    tilt = [0.18, 0.35, -0.14],
  }) {
    const vOff = posArr.length / 4;
    const layerId = layerCounter++;
    const patch = 2;
    const cy = Math.ceil(ny / patch), cz = Math.ceil(nz / patch);
    const [ax, ay, az] = eulerBasis(tilt[0], tilt[1], tilt[2]);
    maxEdgeStep = Math.max(maxEdgeStep, sizeX / (nx - 1), sizeY / (ny - 1), sizeZ / (nz - 1));

    const idx = (i, j, k) => vOff + i * (ny * nz) + j * nz + k;
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) {
        for (let k = 0; k < nz; k++) {
          const lx = (i / (nx - 1) - 0.5) * sizeX;
          const ly = (j / (ny - 1) - 0.5) * sizeY;
          const lz = (k / (nz - 1) - 0.5) * sizeZ;
          const X=2*lx/sizeX,Y=2*ly/sizeY,Z=2*lz/sizeZ;
          const sx=X*Math.sqrt(1-(Y*Y+Z*Z)/2+Y*Y*Z*Z/3);
          const sy=Y*Math.sqrt(1-(X*X+Z*Z)/2+X*X*Z*Z/3);
          const sz=Z*Math.sqrt(1-(X*X+Y*Y)/2+X*X*Y*Y/3);
          const px=center[0]+sizeX*.5*sx*(.92+.08*sy);
          const py=center[1]+sizeY*.5*sy;
          const pz=center[2]+sizeZ*.5*sz*(1-.1*sy);
          const v=local?local.point(i,j,k):[px,py,pz];
          posArr.push(...v,0);
          restArr.push(...v,layerId);
          pinArr.push(local?+local.pin(i,j,k):(k===0?1:0));
          // Visual gradient showing softer outer shell vs stiffer inner core feel
          const radial = Math.hypot(i / (nx - 1) - 0.5, j / (ny - 1) - 0.5, k / (nz - 1) - 0.5);
          const blend = Math.max(0, Math.min(1, (radial - 0.22) * 2.5));
          const col = [
            coreColor[0] * (1 - blend) + outerColor[0] * blend,
            coreColor[1] * (1 - blend) + outerColor[1] * blend,
            coreColor[2] * (1 - blend) + outerColor[2] * blend,
          ];
          metaArr.push(col[0], col[1], col[2], 0.92); // mat_type >= 0.75 => glossy jelly PBR
          clusterIdArr.push(clusterOffset + Math.floor(i / patch) * (cy * cz) + Math.floor(j / patch) * cz + Math.floor(k / patch));
        }
      }
    }
    clusterOffset += Math.ceil(nx / patch) * cy * cz;

    const getP = (i) => [posArr[i * 4], posArr[i * 4 + 1], posArr[i * 4 + 2]];
    const bFaceMap = new Map();
    const regTet = (raw) => {
      let [v0, v1, v2, v3] = raw;
      const p0 = getP(v0), p1 = getP(v1), p2 = getP(v2), p3 = getP(v3);
      let det = vec3Dot(vec3Sub(p1, p0), vec3Cross(vec3Sub(p2, p0), vec3Sub(p3, p0)));
      if (det < 0) { const tmp = v1; v1 = v2; v2 = tmp; det = -det; }
      if(det<1e-10)throw Error("Degenerate tet");
      const vol = det / 6.0;
      // Heterogeneous stiffness: inner 35% core is E_core (up to 15:1 contrast!)
      const cxT = (p0[0] + p1[0] + p2[0] + p3[0]) * 0.25 - center[0];
      const cyT = (p0[1] + p1[1] + p2[1] + p3[1]) * 0.25 - center[1];
      const czT = (p0[2] + p1[2] + p2[2] + p3[2]) * 0.25 - center[2];
      const rNorm = Math.hypot(cxT / (sizeX * 0.5), cyT / (sizeY * 0.5), czT / (sizeZ * 0.5));
      const E = rNorm < 0.52 ? E_core : E_outer;
      tetList.push({ v: [v0, v1, v2, v3], E, nu });

      const mShare = (vol * density) / 4.0;
      posArr[v0 * 4 + 3] += mShare; posArr[v1 * 4 + 3] += mShare;
      posArr[v2 * 4 + 3] += mShare; posArr[v3 * 4 + 3] += mShare;

      // Register all 6 tet edges in fine GNN graph
      const vs = [v0, v1, v2, v3];
      for (let a = 0; a < 4; a++) {
        for (let b = a + 1; b < 4; b++) graphEdges.push([vs[a], vs[b]]);
      }
      // Track exterior boundary faces (appear in exactly 1 tet)
      const tetFaces = [[v0, v1, v2, v3], [v0, v3, v1, v2], [v0, v2, v3, v1], [v1, v3, v2, v0]];
      for (const [a, b, c, opp] of tetFaces) {
        const key = [a, b, c].sort((x, y) => x - y).join("_");
        if (bFaceMap.has(key)) bFaceMap.get(key).count++;
        else bFaceMap.set(key, { a, b, c, opp, count: 1 });
      }
    };

    for (let i = 0; i < nx - 1; i++) {
      for (let j = 0; j < ny - 1; j++) {
        for (let k = 0; k < nz - 1; k++) {
          const v000 = idx(i, j, k), v100 = idx(i + 1, j, k);
          const v010 = idx(i, j + 1, k), v110 = idx(i + 1, j + 1, k);
          const v001 = idx(i, j, k + 1), v101 = idx(i + 1, j, k + 1);
          const v011 = idx(i, j + 1, k + 1), v111 = idx(i + 1, j + 1, k + 1);
          if ((i + j + k) % 2 === 0) {
            regTet([v000, v100, v110, v101]); regTet([v000, v110, v010, v011]);
            regTet([v000, v001, v101, v011]); regTet([v111, v110, v101, v011]);
            regTet([v000, v110, v101, v011]);
          } else {
            regTet([v100, v110, v010, v111]); regTet([v000, v100, v010, v001]);
            regTet([v100, v101, v111, v001]); regTet([v010, v011, v111, v001]);
            regTet([v100, v010, v111, v001]);
          }
        }
      }
    }
    for (let i = vOff; i < posArr.length / 4; i++) {
      posArr[i * 4 + 3] = Math.max(posArr[i * 4 + 3], 1e-4);
    }
    // Orient boundary triangles outward & register as visual/contact faces (isCloth = false!)
    for (const bf of bFaceMap.values()) {
      if (bf.count !== 1) continue;
      let { a, b, c, opp } = bf;
      const pa = getP(a), pb = getP(b), pc = getP(c), po = getP(opp);
      const n = vec3Cross(vec3Sub(pb, pa), vec3Sub(pc, pa));
      if (vec3Dot(n, vec3Sub(pa, po)) < 0) { const tmp = b; b = c; c = tmp; }
      faceList.push({ a, b, c, isCloth: false });
    }
  }
  // Optional fixed lower form: surface contacts only, no tetrahedra or soft-body dynamics.
  if(local?.collider){
    const {cols, rows, point}=local.collider;
    const off=posArr.length/4, layer=layerCounter++;
    for(let i=0;i<cols;i++)for(let j=0;j<rows;j++){
      const p=point(i,j);
      posArr.push(...p,.055);restArr.push(...p,layer);pinArr.push(1);metaArr.push(0,0,0,0);
      clusterIdArr.push(clusterOffset+Math.floor(i/4)*Math.ceil(rows/4)+Math.floor(j/4));
    }
    clusterOffset+=Math.ceil(cols/4)*Math.ceil(rows/4);
    for(let i=0;i<cols;i++)for(let j=0;j<rows-1;j++){
      const a=off+i*rows+j,b=off+((i+1)%cols)*rows+j;
      faceList.push({a,b,c:a+1,isCloth:false},{a:b,b:b+1,c:a+1,isCloth:false});
    }
  }
  const N = posArr.length / 4;
  const F = faceList.length;
  const T = tetList.length;
  const positions = new Float32Array(posArr);
  const restPos = new Float32Array(restArr);
  const pinned = new Float32Array(pinArr);
  const meta = new Float32Array(metaArr);
  const clusterId = new Uint32Array(clusterIdArr);
  const C = Math.max(1, clusterOffset);
  const restExclR2 = (maxEdgeStep * 2.25) ** 2;

  const faces = new Uint32Array(Math.max(F, 1) * 4);
  const faceDmInv = new Float32Array(Math.max(F, 1) * 4);
  const faceArea = new Float32Array(Math.max(F, 1));
  const getP = (i) => [positions[i * 4], positions[i * 4 + 1], positions[i * 4 + 2]];

  for (let fi = 0; fi < F; fi++) {
    const { a, b, c, isCloth } = faceList[fi];
    faces[fi * 4 + 0] = a; faces[fi * 4 + 1] = b; faces[fi * 4 + 2] = c; faces[fi * 4 + 3] = 0;

    const p0 = getP(a), p1 = getP(b), p2 = getP(c);
    const e1 = vec3Sub(p1, p0), e2 = vec3Sub(p2, p0);
    const cr = vec3Cross(e1, e2);
    const area = Math.max(0.5 * vec3Len(cr), 1e-8);
    faceArea[fi] = isCloth ? area : 0.0; // 0 => skip in cloth_elastic_grad!

    if (isCloth) {
      const uAx = vec3Norm(e1);
      const nAx = vec3Norm(cr);
      const vAx = vec3Cross(nAx, uAx);
      const dm00 = vec3Dot(e1, uAx), dm01 = vec3Dot(e2, uAx);
      const dm10 = vec3Dot(e1, vAx), dm11 = vec3Dot(e2, vAx);
      const invDet = 1.0 / (dm00 * dm11 - dm01 * dm10);
      faceDmInv[fi * 4 + 0] = dm11 * invDet;
      faceDmInv[fi * 4 + 1] = -dm10 * invDet;
      faceDmInv[fi * 4 + 2] = -dm01 * invDet;
      faceDmInv[fi * 4 + 3] = dm00 * invDet;
    }

    for (const [u, v, opp] of [[a, b, c], [b, c, a], [c, a, b]]) {
      const k = u < v ? `${u}_${v}` : `${v}_${u}`;
      if (!surfEdgeMap.has(k)) surfEdgeMap.set(k, { u: Math.min(u, v), v: Math.max(u, v), opps: [], norms: [], isCloth });
      const rec = surfEdgeMap.get(k);
      rec.opps.push(opp);
      rec.norms.push(vec3Norm(cr));
      rec.isCloth = rec.isCloth && isCloth;
    }
  }

  // Build Tetrahedral GPU arrays (tets, tetDmInv rows, tetMat = [vol, mu, lam, 0])
  const tets = new Uint32Array(Math.max(T, 1) * 4);
  const tetDmInv = new Float32Array(Math.max(T, 1) * 12); // 3 vec4/tet
  const tetMat = new Float32Array(Math.max(T, 1) * 4);
  for (let ti = 0; ti < T; ti++) {
    const { v: [v0, v1, v2, v3], E, nu } = tetList[ti];
    tets[ti * 4 + 0] = v0; tets[ti * 4 + 1] = v1; tets[ti * 4 + 2] = v2; tets[ti * 4 + 3] = v3;
    const p0 = getP(v0), d1 = vec3Sub(getP(v1), p0), d2 = vec3Sub(getP(v2), p0), d3 = vec3Sub(getP(v3), p0);
    const c0 = vec3Cross(d2, d3), c1 = vec3Cross(d3, d1), c2 = vec3Cross(d1, d2);
    const det = Math.max(vec3Dot(d1, c0), 1e-10);
    const invDet = 1.0 / det;
    tetDmInv[ti * 12 + 0] = c0[0] * invDet; tetDmInv[ti * 12 + 1] = c0[1] * invDet; tetDmInv[ti * 12 + 2] = c0[2] * invDet;
    tetDmInv[ti * 12 + 4] = c1[0] * invDet; tetDmInv[ti * 12 + 5] = c1[1] * invDet; tetDmInv[ti * 12 + 6] = c1[2] * invDet;
    tetDmInv[ti * 12 + 8] = c2[0] * invDet; tetDmInv[ti * 12 + 9] = c2[1] * invDet; tetDmInv[ti * 12 + 10] = c2[2] * invDet;
    const vol = det / 6.0;
    const tMu = E / (2.0 * (1.0 + nu));
    const tLam = (E * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
    tetMat[ti * 4 + 0] = vol; tetMat[ti * 4 + 1] = tMu; tetMat[ti * 4 + 2] = tLam;
  }

  // Surface edges (for EE contact) + dihedral cloth hinges + full fine CSR graph + 2-level coarse CSR
  const edgesArr = [];
  const hingesArr = [];
  const hingeWArr = [];
  const adjSets = Array.from({ length: N }, (_, i) => new Set([i]));

  for (const e of surfEdgeMap.values()) {
    edgesArr.push(e.u, e.v);
    adjSets[e.u].add(e.v);
    adjSets[e.v].add(e.u);
    if (e.isCloth && e.opps.length === 2) {
      hingesArr.push(e.opps[0], e.opps[1], e.u, e.v);
      hingeWArr.push(kb * vec3Len(vec3Sub(getP(e.v), getP(e.u))));
    }
  }
  for (const [u, v] of graphEdges) {
    adjSets[u].add(v);
    adjSets[v].add(u);
  }

  const csrRowPtr = new Uint32Array(N + 1);
  let totalNbr = 0;
  for (let i = 0; i < N; i++) { csrRowPtr[i] = totalNbr; totalNbr += adjSets[i].size; }
  csrRowPtr[N] = totalNbr;
  const csrNeighbors = new Uint32Array(totalNbr);
  let ptr = 0;
  for (let i = 0; i < N; i++) for (const nb of adjSets[i]) csrNeighbors[ptr++] = nb;

  // Coarse 2-level V-cycle cluster graph (matching train_tiny_nedo_v2.py!)
  const cCounts = new Float32Array(C);
  const cAdjSets = Array.from({ length: C }, (_, c) => new Set([c]));
  for (let i = 0; i < N; i++) {
    const cu = clusterId[i];
    cCounts[cu] += 1;
    for (const nb of adjSets[i]) {
      const cv = clusterId[nb];
      if (cu !== cv) cAdjSets[cu].add(cv);
    }
  }
  const clusterInvSize = new Float32Array(C);
  for (let c = 0; c < C; c++) clusterInvSize[c] = 1.0 / Math.max(cCounts[c], 1.0);
  const coarseRowPtr = new Uint32Array(C + 1);
  let cTotalNbr = 0;
  for (let c = 0; c < C; c++) { coarseRowPtr[c] = cTotalNbr; cTotalNbr += cAdjSets[c].size; }
  coarseRowPtr[C] = cTotalNbr;
  const coarseNeighbors = new Uint32Array(Math.max(cTotalNbr, 1));
  let cPtr = 0;
  for (let c = 0; c < C; c++) for (const nb of cAdjSets[c]) coarseNeighbors[cPtr++] = nb;

  // Level-2 Ultra-Coarse Super-Cluster Graph for Tiny-NeDO v3 (3-Level V-Cycle)
  const superG = buildCoarseGraph(C, coarseRowPtr, coarseNeighbors, 16);
  const S2 = superG.numClusters;

return {positions,restPos,pinned,faces,faceDmInv,faceArea,hinges:new Uint32Array(hingesArr),hingeWeight:new Float32Array(hingeWArr),edges:new Uint32Array(edgesArr),tets,tetDmInv,tetMat,csrRowPtr,csrNeighbors,clusterId,clusterInvSize,coarseRowPtr,coarseNeighbors,superId:superG.clusterId,superInvSize:superG.clusterInvSize,superRowPtr:superG.coarseRowPtr,superNeighbors:superG.coarseNeighbors,restExclR2,clothF,split};
}
