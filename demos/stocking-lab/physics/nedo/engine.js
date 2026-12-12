/**
 * Zero-Readback 60 FPS WebGPU Tiny-NeDO Engine Orchestrator (Zero-Build ESM)
 * ==========================================================================
 * - Tiny-NeDO v3 (3-level V-cycle, 13,384 weights) or v2 (2-level, 11,272 weights)
 * - 3-tier shader selection: `shader-f16 + subgroups` -> `shader-f16` -> `f32`
 * - Zero-readback GPU VT + EE self-contact & VT + EE Planar-DAT truncation
 * - Unified Cloth (Anisotropic + Wind/Aero) + Volumetric Neo-Hookean Tets
 * - Colliders: Floor + Sphere + Oriented ABD Box + up to 32 Dynamic Capsules
 * - Kinematic Moving Bone Pins (`setPinTargets`) for rigged character attachments
 *
 * Types are in engine.d.ts.
 */

import { SIM_PARAMS as BASE_SIM_PARAMS, DAT_PARAMS, packUniforms } from "./uniforms.js?v=cuff1";
import { HASH_TABLE_SIZE, MAX_VT_PAIRS, MAX_EE_PAIRS, encodeSubsteps } from "./step_sequence.js";

// The base shader/layout URLs remain compatible with browser tabs opened
// before this release. This engine binds the additional trailing vec4.
const SIM_PARAMS = {
  ...BASE_SIM_PARAMS, shader: "physics_grad_contact.wgsl", size: BASE_SIM_PARAMS.size + 16,
  fields: [...BASE_SIM_PARAMS.fields, {name:"contact_response", type:"vec4f", offset:BASE_SIM_PARAMS.size}],
};

const EXPECTED_V3_WEIGHTS = 13384;
const EXPECTED_V2_WEIGHTS = 11272;
const MAX_CAPSULES = 32;
const CAPSULE_UNIFORM_BYTES = 16 + MAX_CAPSULES * 48; // 1552 B

export class TinyNedoWebGPUSolver {
  constructor(device, mesh, weightBytes, shaders, opts = {}) {
    this.device = device;
    this.hasF16 = Boolean(opts.hasF16);
    this.hasSubgroups = Boolean(opts.hasSubgroups);
    this.activeCapsules = 0;
    this.hasPinTargets = false;

    const bytesPerWeight = this.hasF16 ? 2 : 4;
    const isV3Bytes = weightBytes.byteLength === EXPECTED_V3_WEIGHTS * bytesPerWeight;
    const isV2Bytes = weightBytes.byteLength === EXPECTED_V2_WEIGHTS * bytesPerWeight;
    if (!isV3Bytes && !isV2Bytes) {
      throw new Error(
        `TinyNedoWebGPUSolver: expected ${EXPECTED_V3_WEIGHTS * bytesPerWeight} (v3) or ${EXPECTED_V2_WEIGHTS * bytesPerWeight} (v2) weight bytes, got ${weightBytes.byteLength}`
      );
    }
    // The v3 level needs its shader and all four super-cluster arrays of the mesh.
    this.isV3 = isV3Bytes && Boolean(shaders.superV3) &&
      Boolean(mesh.superId && mesh.superInvSize && mesh.superRowPtr && mesh.superNeighbors);
    const S2 = this.isV3 ? mesh.superInvSize.length : 0;
    this.numSupers = S2;

    const N = mesh.positions.length / 4;
    const F = mesh.faces.length / 4;
    const H = mesh.hinges.length / 4;
    const E = mesh.edges.length / 2;
    const T = mesh.tets ? mesh.tets.length / 4 : 0;
    const C = mesh.clusterInvSize.length;
    this.numVerts = N;
    this.numFaces = F;
    this.numHinges = H;
    this.numEdges = E;
    this.numTets = T;
    this.numClusters = C;
    this.reduceParts = Math.ceil(N / 64);
    this.restExclR2 = mesh.restExclR2 ?? 0.0064;

    const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const V_S = S | GPUBufferUsage.VERTEX;
    const U = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    const mkBuf = (dataOrSize, usage) => {
      const size = typeof dataOrSize === "number"
        ? Math.max(16, Math.ceil(dataOrSize / 16) * 16)
        : Math.max(16, Math.ceil(dataOrSize.byteLength / 16) * 16);
      const buf = device.createBuffer({ size, usage });
      if (typeof dataOrSize !== "number") {
        const bytes = dataOrSize instanceof ArrayBuffer
          ? new Uint8Array(dataOrSize)
          : new Uint8Array(dataOrSize.buffer, dataOrSize.byteOffset, dataOrSize.byteLength);
        device.queue.writeBuffer(buf, 0, bytes);
      }
      return buf;
    };

    const restPos = mesh.restPos ?? mesh.positions;
    const velInit = new Float32Array(N * 4);
    for (let i = 0; i < N; i++) velInit[i * 4 + 3] = mesh.pinned[i];
    const initLogS = Math.log(1e-4);

    this.simUniformBuf = mkBuf(SIM_PARAMS.size, U);
    this.tetUniformBuf = mkBuf(new Uint32Array([T, 0, 0, 0]), U);
    this.nedoUniformBuf = mkBuf(new Uint32Array([N, this.reduceParts, C, 0]), U);
    this.datUniformBuf = mkBuf(128, U);
    this.capSetBuf = mkBuf(CAPSULE_UNIFORM_BYTES, U);
    this.pinTargetsBuf = mkBuf(N * 16, S);

    const weightsBuf = mkBuf(weightBytes, S);
    this.facesBuf = mkBuf(F > 0 ? mesh.faces : new Uint32Array(4), S);
    // Wrap lab modification: expose the cloth rest metric buffer for tension control.
    const dmBuf = this.clothMetricBuf = mkBuf(F > 0 ? mesh.faceDmInv : new Float32Array(4), S);
    const areaBuf = mkBuf(F > 0 ? mesh.faceArea : new Float32Array(4), S);
    const hingesBuf = mkBuf(H > 0 ? mesh.hinges : new Uint32Array(4), S);
    const hingeWBuf = mkBuf(H > 0 ? mesh.hingeWeight : new Float32Array(4), S);
    const edgesBuf = mkBuf(E > 0 ? mesh.edges : new Uint32Array(4), S);
    const restPosBuf = mkBuf(restPos, S);
    const tetsBuf = mkBuf(T > 0 && mesh.tets ? mesh.tets : new Uint32Array(4), S);
    const tetDmBuf = mkBuf(T > 0 && mesh.tetDmInv ? mesh.tetDmInv : new Float32Array(12), S);
    const tetMatBuf = this.tetMaterialBuf = mkBuf(T > 0 && mesh.tetMat ? mesh.tetMat : new Float32Array(4), S);
    const csrRowBuf = mkBuf(mesh.csrRowPtr, S);
    const csrNbrBuf = mkBuf(mesh.csrNeighbors, S);
    const clusterIdBuf = mkBuf(mesh.clusterId, S);
    const clusterInvBuf = mkBuf(mesh.clusterInvSize, S);
    const coarseRowBuf = mkBuf(mesh.coarseRowPtr, S);
    const coarseNbrBuf = mkBuf(mesh.coarseNeighbors, S);

    this.posCurrBuf = mkBuf(mesh.positions, V_S);
    this.velCurrBuf = mkBuf(velInit, S);
    this.inertialBuf = mkBuf(mesh.positions, S);
    this.candidateBuf = mkBuf(mesh.positions, S);
    this.gradBuf = mkBuf(N * 16, S);
    this.rawGradBuf = mkBuf(N * 16, S);
    this.lastGradBuf = mkBuf(N * 16, S);
    this.lastUpdateBuf = mkBuf(N * 16, S);
    this.logScaleBuf = mkBuf(new Float32Array([initLogS, initLogS, initLogS, 0, initLogS, initLogS, initLogS, 0]), S);
    this.updateOutBuf = mkBuf(N * 16, S);

    const predDispBuf = mkBuf(N * 16, S);
    const reduceStatsBuf = mkBuf(this.reduceParts * 16, S);
    const h0Buf = mkBuf(N * 32 * 4, S);
    const vBuf = mkBuf(N * 32 * 4, S);
    const dirBuf = mkBuf(N * 16, S);
    const poolAccBuf = mkBuf(32 * 4, S);
    const coarseAccBuf = mkBuf(C * 32 * 4, S);
    const coarseHBuf = mkBuf(C * 32 * 4, S);
    const coarseOutBuf = mkBuf(C * 32 * 4, S);
    const fracU32Buf = mkBuf(N * 4, S);

    let superUniformBuf = null, superIdBuf = null, superInvBuf = null, superRowBuf = null, superNbrBuf = null;
    let superAccBuf = null, superHBuf = null, superOutBuf = null;
    if (this.isV3) {
      superUniformBuf = mkBuf(new Uint32Array([C, S2, this.hasF16 ? 1 : 0, 0]), U);
      superIdBuf = mkBuf(mesh.superId, S);
      superInvBuf = mkBuf(mesh.superInvSize, S);
      superRowBuf = mkBuf(mesh.superRowPtr, S);
      superNbrBuf = mkBuf(mesh.superNeighbors, S);
      superAccBuf = mkBuf(Math.max(S2, 1) * 32 * 4, S);
      superHBuf = mkBuf(Math.max(S2, 1) * 32 * 4, S);
      superOutBuf = mkBuf(Math.max(S2, 1) * 32 * 4, S);
    }

    const hashHeadBuf = mkBuf(HASH_TABLE_SIZE * 4, S);
    const primNextBuf = mkBuf(Math.max(F, E, 1) * 4, S);
    const vtPairsBuf = mkBuf(MAX_VT_PAIRS * 8, S);
    const eePairsBuf = mkBuf(MAX_EE_PAIRS * 8, S);
    const pairCountsBuf = mkBuf(16, S);
    this.indirectBuf = mkBuf(32, S | GPUBufferUsage.INDIRECT);
    const indUniformBuf = mkBuf(new Uint32Array([MAX_VT_PAIRS, MAX_EE_PAIRS, 0, 0]), U);

    const mPhys = device.createShaderModule({ code: shaders.physics });
    const mTet = device.createShaderModule({ code: shaders.tet });
    const mNedo = device.createShaderModule({ code: shaders.nedo });
    const mDat = device.createShaderModule({ code: shaders.dat });
    const mInd = device.createShaderModule({
      code: `
        struct IndParams { max_vt: u32, max_ee: u32, _p0: u32, _p1: u32 };
        @group(0) @binding(0) var<uniform> ip: IndParams;
        @group(0) @binding(1) var<storage, read_write> pair_counts: array<u32>;
        @group(0) @binding(2) var<storage, read_write> indirect: array<u32>;
        @compute @workgroup_size(1)
        fn build_indirect() {
          let vt = min(pair_counts[0], ip.max_vt);
          let ee = min(pair_counts[1], ip.max_ee);
          pair_counts[0] = vt;
          pair_counts[1] = ee;
          indirect[0] = (vt + 63u) / 64u; indirect[1] = 1u; indirect[2] = 1u; indirect[3] = 0u;
          indirect[4] = (ee + 63u) / 64u; indirect[5] = 1u; indirect[6] = 1u; indirect[7] = 0u;
        }
      `,
    });

    const cp = (module, entryPoint) =>
      device.createComputePipeline({ layout: "auto", compute: { module, entryPoint } });

    this.pPrepare = cp(mPhys, "prepare_step");
    this.pVertexGrad = cp(mPhys, "vertex_grad_sdf");
    this.pElasticGrad = cp(mPhys, "cloth_elastic_grad");
    this.pTetElastic = cp(mTet, "tet_elastic_grad");
    this.pHashClear = cp(mPhys, "hash_clear");
    this.pHashClearEE = cp(mPhys, "hash_clear_ee");
    this.pHashInsert = cp(mPhys, "hash_insert_faces");
    this.pHashQuery = cp(mPhys, "hash_query_vt");
    this.pHashInsertEE = cp(mPhys, "hash_insert_edges");
    this.pHashQueryEE = cp(mPhys, "hash_query_ee");
    this.pBuildIndirect = cp(mInd, "build_indirect");
    this.pVtContactGrad = cp(mPhys, "cloth_vt_contact_grad");
    this.pEeContactGrad = cp(mPhys, "cloth_ee_contact_grad");

    this.pNedoReduce = cp(mNedo, "nedo_reduce");
    this.pNedoEncode = cp(mNedo, "nedo_encode");
    this.pNedoRestrict = cp(mNedo, "nedo_restrict");
    this.pNedoCoarse1 = cp(mNedo, "nedo_coarse1");
    this.pNedoCoarse2 = cp(mNedo, "nedo_coarse2");
    this.pNedoProlong = cp(mNedo, "nedo_prolong");
    this.pNedoUpdate = cp(mNedo, "nedo_update");
    this.pNedoFinish = cp(mNedo, "nedo_finish");

    if (this.isV3) {
      const mSuper = device.createShaderModule({ code: shaders.superV3 });
      this.pSuperClear = cp(mSuper, "super_clear");
      this.pSuperRestrict = cp(mSuper, "super_restrict");
      this.pSuperHop1 = cp(mSuper, "super_hop1");
      this.pSuperHop2 = cp(mSuper, "super_hop2");
      this.pSuperProlong = cp(mSuper, "super_prolong");
    }

    this.pDatInit = cp(mDat, "dat_init");
    this.pDatVtTrunc = cp(mDat, "dat_vt_truncate");
    this.pDatEeTrunc = cp(mDat, "dat_ee_truncate");
    this.pDatApplyPred = cp(mDat, "dat_apply_pred");
    this.pDatApply = cp(mDat, "dat_apply_and_accept");
    this.pDatCommitScale = cp(mDat, "dat_commit_scale");
    this.pFinishStep = cp(mDat, "finish_step");

    const bgAuto = (pipe, group, pairs) =>
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(group),
        entries: pairs.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });

    this.bgs = {
      ind: [bgAuto(this.pBuildIndirect, 0, [[0, indUniformBuf], [1, pairCountsBuf], [2, this.indirectBuf]])],
      prepare: [
        bgAuto(this.pPrepare, 0, [[0, this.simUniformBuf]]),
        bgAuto(this.pPrepare, 1, [[0, this.posCurrBuf], [1, this.velCurrBuf], [2, this.inertialBuf], [3, this.candidateBuf], [5, predDispBuf]]),
        bgAuto(this.pPrepare, 2, []),
        bgAuto(this.pPrepare, 3, [[0, this.capSetBuf], [1, this.pinTargetsBuf]]),
      ],
      hashClear: [
        bgAuto(this.pHashClear, 0, [[0, this.simUniformBuf]]),
        bgAuto(this.pHashClear, 1, []),
        bgAuto(this.pHashClear, 2, [[0, hashHeadBuf], [3, pairCountsBuf]]),
      ],
      hashClearEE: [
        bgAuto(this.pHashClearEE, 0, [[0, this.simUniformBuf]]),
        bgAuto(this.pHashClearEE, 1, []),
        bgAuto(this.pHashClearEE, 2, [[0, hashHeadBuf], [3, pairCountsBuf]]),
      ],
      hashInsert: [
        bgAuto(this.pHashInsert, 0, [[0, this.simUniformBuf], [1, this.facesBuf]]),
        bgAuto(this.pHashInsert, 1, [[3, this.candidateBuf]]),
        bgAuto(this.pHashInsert, 2, [[0, hashHeadBuf], [1, primNextBuf]]),
      ],
      hashQuery: [
        bgAuto(this.pHashQuery, 0, [[0, this.simUniformBuf], [1, this.facesBuf], [7, restPosBuf]]),
        bgAuto(this.pHashQuery, 1, [[3, this.candidateBuf]]),
        bgAuto(this.pHashQuery, 2, [[0, hashHeadBuf], [1, primNextBuf], [2, vtPairsBuf], [3, pairCountsBuf]]),
      ],
      hashInsertEE: [
        bgAuto(this.pHashInsertEE, 0, [[0, this.simUniformBuf], [6, edgesBuf]]),
        bgAuto(this.pHashInsertEE, 1, [[3, this.candidateBuf]]),
        bgAuto(this.pHashInsertEE, 2, [[0, hashHeadBuf], [1, primNextBuf]]),
      ],
      hashQueryEE: [
        bgAuto(this.pHashQueryEE, 0, [[0, this.simUniformBuf], [6, edgesBuf], [7, restPosBuf]]),
        bgAuto(this.pHashQueryEE, 1, [[3, this.candidateBuf]]),
        bgAuto(this.pHashQueryEE, 2, [[0, hashHeadBuf], [1, primNextBuf], [3, pairCountsBuf], [4, eePairsBuf]]),
      ],
      vertexGrad: [
        bgAuto(this.pVertexGrad, 0, [[0, this.simUniformBuf], [7, restPosBuf]]),
        bgAuto(this.pVertexGrad, 1, [[0, this.posCurrBuf], [1, this.velCurrBuf], [2, this.inertialBuf], [3, this.candidateBuf], [4, this.gradBuf]]),
        bgAuto(this.pVertexGrad, 2, []),
        bgAuto(this.pVertexGrad, 3, [[0, this.capSetBuf]]),
      ],
      elasticGrad: [
        bgAuto(this.pElasticGrad, 0, [[0, this.simUniformBuf], [1, this.facesBuf], [2, dmBuf], [3, areaBuf], [4, hingesBuf], [5, hingeWBuf]]),
        bgAuto(this.pElasticGrad, 1, [[1, this.velCurrBuf], [3, this.candidateBuf], [4, this.gradBuf]]),
      ],
      tetElastic: [
        bgAuto(this.pTetElastic, 0, [[0, this.tetUniformBuf], [1, tetsBuf], [2, tetDmBuf], [3, tetMatBuf], [4, this.candidateBuf], [5, this.gradBuf]]),
      ],
      vtContactGrad: [
        bgAuto(this.pVtContactGrad, 0, [[0, this.simUniformBuf], [1, this.facesBuf], [7, restPosBuf]]),
        bgAuto(this.pVtContactGrad, 1, [[0, this.posCurrBuf], [3, this.candidateBuf], [4, this.gradBuf]]),
        bgAuto(this.pVtContactGrad, 2, [[2, vtPairsBuf], [3, pairCountsBuf]]),
      ],
      eeContactGrad: [
        bgAuto(this.pEeContactGrad, 0, [[0, this.simUniformBuf], [6, edgesBuf], [7, restPosBuf]]),
        bgAuto(this.pEeContactGrad, 1, [[0, this.posCurrBuf], [3, this.candidateBuf], [4, this.gradBuf]]),
        bgAuto(this.pEeContactGrad, 2, [[3, pairCountsBuf], [4, eePairsBuf]]),
      ],
      nedoReduce: [
        bgAuto(this.pNedoReduce, 0, [[0, this.nedoUniformBuf]]),
        bgAuto(this.pNedoReduce, 1, [[0, this.gradBuf], [1, this.rawGradBuf]]),
        bgAuto(this.pNedoReduce, 2, [[0, reduceStatsBuf], [4, poolAccBuf], [5, coarseAccBuf]]),
      ],
      nedoEncode: [
        bgAuto(this.pNedoEncode, 0, [[0, this.nedoUniformBuf], [1, weightsBuf]]),
        bgAuto(this.pNedoEncode, 1, [[1, this.rawGradBuf], [2, this.lastGradBuf], [3, this.lastUpdateBuf], [4, this.logScaleBuf]]),
        bgAuto(this.pNedoEncode, 2, [[0, reduceStatsBuf], [1, h0Buf], [2, vBuf]]),
      ],
      nedoRestrict: [
        bgAuto(this.pNedoRestrict, 0, [[0, this.nedoUniformBuf], [4, clusterIdBuf]]),
        bgAuto(this.pNedoRestrict, 1, []),
        bgAuto(this.pNedoRestrict, 2, [[2, vBuf], [5, coarseAccBuf]]),
      ],
      nedoCoarse1: [
        bgAuto(this.pNedoCoarse1, 0, [[0, this.nedoUniformBuf], [1, weightsBuf], [5, clusterInvBuf], [6, coarseRowBuf], [7, coarseNbrBuf]]),
        bgAuto(this.pNedoCoarse1, 1, []),
        bgAuto(this.pNedoCoarse1, 2, [[5, coarseAccBuf], [6, coarseHBuf]]),
      ],
      nedoCoarse2: [
        bgAuto(this.pNedoCoarse2, 0, [[0, this.nedoUniformBuf], [1, weightsBuf], [6, coarseRowBuf], [7, coarseNbrBuf]]),
        bgAuto(this.pNedoCoarse2, 1, []),
        bgAuto(this.pNedoCoarse2, 2, [[6, coarseHBuf], [7, coarseOutBuf]]),
      ],
      nedoProlong: [
        bgAuto(this.pNedoProlong, 0, [[0, this.nedoUniformBuf], [4, clusterIdBuf]]),
        bgAuto(this.pNedoProlong, 1, []),
        bgAuto(this.pNedoProlong, 2, [[1, h0Buf], [7, coarseOutBuf]]),
      ],
      nedoUpdate: [
        bgAuto(this.pNedoUpdate, 0, [[0, this.nedoUniformBuf], [1, weightsBuf], [2, csrRowBuf], [3, csrNbrBuf]]),
        bgAuto(this.pNedoUpdate, 1, []),
        bgAuto(this.pNedoUpdate, 2, [[1, h0Buf], [2, vBuf], [3, dirBuf], [4, poolAccBuf]]),
      ],
      nedoFinish: [
        bgAuto(this.pNedoFinish, 0, [[0, this.nedoUniformBuf], [1, weightsBuf]]),
        bgAuto(this.pNedoFinish, 1, [[1, this.rawGradBuf], [4, this.logScaleBuf], [5, this.updateOutBuf]]),
        bgAuto(this.pNedoFinish, 2, [[3, dirBuf], [4, poolAccBuf]]),
      ],
      datInit: [
        bgAuto(this.pDatInit, 0, [[0, this.datUniformBuf]]),
        bgAuto(this.pDatInit, 1, [[8, fracU32Buf]]),
      ],
      datVtPred: [
        bgAuto(this.pDatVtTrunc, 0, [[0, this.datUniformBuf], [1, this.facesBuf], [2, vtPairsBuf], [3, pairCountsBuf]]),
        bgAuto(this.pDatVtTrunc, 1, [[2, this.candidateBuf], [3, predDispBuf], [8, fracU32Buf]]),
      ],
      datEePred: [
        bgAuto(this.pDatEeTrunc, 0, [[0, this.datUniformBuf], [3, pairCountsBuf], [4, edgesBuf], [5, eePairsBuf]]),
        bgAuto(this.pDatEeTrunc, 1, [[2, this.candidateBuf], [3, predDispBuf], [8, fracU32Buf]]),
      ],
      datVt: [
        bgAuto(this.pDatVtTrunc, 0, [[0, this.datUniformBuf], [1, this.facesBuf], [2, vtPairsBuf], [3, pairCountsBuf]]),
        bgAuto(this.pDatVtTrunc, 1, [[2, this.candidateBuf], [3, this.updateOutBuf], [8, fracU32Buf]]),
      ],
      datEe: [
        bgAuto(this.pDatEeTrunc, 0, [[0, this.datUniformBuf], [3, pairCountsBuf], [4, edgesBuf], [5, eePairsBuf]]),
        bgAuto(this.pDatEeTrunc, 1, [[2, this.candidateBuf], [3, this.updateOutBuf], [8, fracU32Buf]]),
      ],
      datApplyPred: [
        bgAuto(this.pDatApplyPred, 0, [[0, this.datUniformBuf], [6, this.capSetBuf]]),
        bgAuto(this.pDatApplyPred, 1, [[0, this.posCurrBuf], [1, this.velCurrBuf], [2, this.candidateBuf], [3, predDispBuf], [8, fracU32Buf]]),
      ],
      datApply: [
        bgAuto(this.pDatApply, 0, [[0, this.datUniformBuf], [6, this.capSetBuf]]),
        bgAuto(this.pDatApply, 1, [[0, this.posCurrBuf], [1, this.velCurrBuf], [2, this.candidateBuf], [3, this.updateOutBuf], [4, this.rawGradBuf], [5, this.lastGradBuf], [6, this.lastUpdateBuf], [8, fracU32Buf]]),
      ],
      datCommitScale: [
        bgAuto(this.pDatCommitScale, 0, []),
        bgAuto(this.pDatCommitScale, 1, [[7, this.logScaleBuf]]),
      ],
      finishStep: [
        bgAuto(this.pFinishStep, 0, [[0, this.datUniformBuf]]),
        bgAuto(this.pFinishStep, 1, [[0, this.posCurrBuf], [1, this.velCurrBuf], [2, this.candidateBuf]]),
      ],
    };

    if (this.isV3) {
      this.bgs.superClear = [
        bgAuto(this.pSuperClear, 0, [[0, superUniformBuf]]),
        bgAuto(this.pSuperClear, 1, [[1, superAccBuf]]),
      ];
      this.bgs.superRestrict = [
        bgAuto(this.pSuperRestrict, 0, [[0, superUniformBuf], [2, superIdBuf]]),
        bgAuto(this.pSuperRestrict, 1, [[0, coarseHBuf], [1, superAccBuf]]),
      ];
      this.bgs.superHop1 = [
        bgAuto(this.pSuperHop1, 0, [[0, superUniformBuf], [1, weightsBuf], [3, superInvBuf], [4, superRowBuf], [5, superNbrBuf]]),
        bgAuto(this.pSuperHop1, 1, [[1, superAccBuf], [2, superHBuf]]),
      ];
      this.bgs.superHop2 = [
        bgAuto(this.pSuperHop2, 0, [[0, superUniformBuf], [1, weightsBuf], [4, superRowBuf], [5, superNbrBuf]]),
        bgAuto(this.pSuperHop2, 1, [[2, superHBuf], [3, superOutBuf]]),
      ];
      this.bgs.superProlong = [
        bgAuto(this.pSuperProlong, 0, [[0, superUniformBuf], [2, superIdBuf]]),
        bgAuto(this.pSuperProlong, 1, [[0, coarseHBuf], [3, superOutBuf]]),
      ];
    }
  }

  setCapsules(capsules) {
    const n = Math.min(capsules.length, MAX_CAPSULES);
    this.activeCapsules = n;
    const buf = new ArrayBuffer(CAPSULE_UNIFORM_BYTES);
    const u32 = new Uint32Array(buf);
    const f32 = new Float32Array(buf);
    u32[0] = n;
    for (let i = 0; i < n; i++) {
      const c = capsules[i];
      const base = 4 + i * 12;
      f32[base + 0] = c.a[0]; f32[base + 1] = c.a[1]; f32[base + 2] = c.a[2]; f32[base + 3] = c.radius;
      f32[base + 4] = c.b[0]; f32[base + 5] = c.b[1]; f32[base + 6] = c.b[2]; f32[base + 7] = 0;
      const v = c.vel ?? [0, 0, 0];
      f32[base + 8] = v[0]; f32[base + 9] = v[1]; f32[base + 10] = v[2]; f32[base + 11] = 0;
    }
    this.device.queue.writeBuffer(this.capSetBuf, 0, buf);
  }

  setPinTargets(targets) {
    this.hasPinTargets = true;
    this.device.queue.writeBuffer(
      this.pinTargetsBuf, 0, targets.buffer, targets.byteOffset, Math.min(targets.byteLength, this.numVerts * 16)
    );
  }

  static async load(device, mesh, baseUrl = ".", opts = {}) {
    const hasF16 = (opts.preferF16 ?? true) && device.features.has("shader-f16");
    const hasSubgroups = hasF16 && (opts.preferSubgroups ?? true) && device.features.has("subgroups");
    const ext = hasF16 ? "f16" : "f32";
    const nedoPath = hasSubgroups
      ? `${baseUrl}/shaders/tiny_nedo_v2_f16_subgroups.wgsl`
      : hasF16
        ? `${baseUrl}/shaders/tiny_nedo_v2_f16.wgsl`
        : `${baseUrl}/shaders/tiny_nedo_v2.wgsl`;

    const noCache = { cache: "no-store" };
    let weightBytes = null;
    const v3Res = await fetch(`${baseUrl}/weights/tiny_nedo_v3_w32.${ext}.bin`, noCache);
    if (v3Res.ok) {
      const b = await v3Res.arrayBuffer();
      if (b.byteLength === EXPECTED_V3_WEIGHTS * (hasF16 ? 2 : 4)) weightBytes = b;
    }
    if (!weightBytes) {
      weightBytes = await fetch(`${baseUrl}/weights/tiny_nedo_v2_w32.${ext}.bin`, noCache).then((r) => r.arrayBuffer());
    }
    const [physics, tet, nedo, superV3, dat] = await Promise.all([
      fetch(`${baseUrl}/shaders/physics_grad_contact.wgsl?v=settle1`, noCache).then((r) => r.text()),
      fetch(`${baseUrl}/shaders/tet_grad.wgsl`, noCache).then((r) => r.text()),
      fetch(nedoPath, noCache).then((r) => r.text()),
      fetch(`${baseUrl}/shaders/tiny_nedo_v3_super.wgsl`, noCache).then((r) => r.ok ? r.text() : ""),
      fetch(`${baseUrl}/shaders/planar_dat.wgsl`, noCache).then((r) => r.text()),
    ]);
    return new TinyNedoWebGPUSolver(device, mesh, weightBytes, { physics, tet, nedo, superV3, dat }, { hasF16, hasSubgroups });
  }

  eeEnabled(opts = {}) {
    return (opts.enableEE ?? true) && this.numEdges > 0;
  }

  /**
   * SimParams and DatParams for one step with `opts` (the options of encodeStep).
   * Pure: reads solver state, makes no GPU calls. Layouts are in uniforms.js.
   * @returns {{ sim: ArrayBuffer, dat: ArrayBuffer }}
   */
  packStepUniforms(opts = {}) {
    const substeps = opts.substeps ?? 2;
    const dt = (opts.dt ?? 1 / 60) / substeps;
    const mu = opts.mu ?? 30.0;
    const ka = opts.ka ?? 30.0;
    const bulk = mu + ka;
    const slope = (bulk * (1e-10 - 1.0) - mu) / 2e-10;
    const queryRadius = opts.queryRadius ?? 0.036;
    const usePinTargets = opts.usePinTargets ?? this.hasPinTargets;
    const sp = opts.spherePos ?? [0, -10, 0, 0];
    const sv = opts.sphereVel ?? [0, 0, 0, opts.sdfStiffness ?? 5e4];
    const bp = opts.boxPos ?? [0, -10, 0, 0];
    const bh = opts.boxHalf ?? [0.1, 0.1, 0.1];
    const r0 = opts.boxRot0 ?? [1, 0, 0];
    const r1 = opts.boxRot1 ?? [0, 1, 0];
    const r2 = opts.boxRot2 ?? [0, 0, 1];
    const bv = opts.boxVel ?? [0, 0, 0];
    const pt = opts.pullTarget ?? [0, 0, 0];
    const wind = opts.wind ?? [0, 0, 0];
    const floorY = opts.floorY ?? 0.0;

    const sim = packUniforms(SIM_PARAMS, {
      num_verts: this.numVerts, num_faces: this.numFaces, num_hinges: this.numHinges, num_edges: this.numEdges,
      dt, gravity: opts.gravity ?? 9.81, damping: opts.damping ?? 0.3, mu,
      bulk, stretch_slope: slope, contact_r: opts.contactRadius ?? 0.012, contact_k: opts.contactStiffness ?? 1.8e4,
      friction: opts.friction ?? 0.35, friction_eps: 0.01, query_radius: queryRadius, curv_thresh: 0.0,
      pull_target: [pt[0], pt[1], pt[2], opts.pullStiffness ?? 0.0],
      pull_vertex: opts.pullVertex ?? 0, max_vt_pairs: MAX_VT_PAIRS, rest_excl_r2: this.restExclR2, hash_table_mask: HASH_TABLE_SIZE - 1,
      sphere_pos: [sp[0], sp[1], sp[2], sp[3]],
      sphere_vel: [sv[0], sv[1], sv[2], sv[3]],
      box_pos: [bp[0], bp[1], bp[2], bp[3]],
      box_half: [bh[0], bh[1], bh[2], opts.pinchRadius ?? 0.085],
      box_rot0: [r0[0], r0[1], r0[2], bv[0]],
      box_rot1: [r1[0], r1[1], r1[2], bv[1]],
      box_rot2: [r2[0], r2[1], r2[2], bv[2]],
      ee_params: [MAX_EE_PAIRS, this.eeEnabled(opts) ? 1 : 0, this.activeCapsules, usePinTargets ? 1 : 0],
      wind_vec: [wind[0], wind[1], wind[2], opts.windDrag ?? 0.0],
      cuff_support: opts.cuffSupport ?? [0, 0, 0, 0],
      contact_response: [opts.contactDamping ?? 0, opts.contactCompressionOnly ? 1 : 0, 0, 0],
      aniso_params: [opts.warpScale ?? 1.0, opts.weftScale ?? 1.0, opts.windLift ?? 0.35, floorY],
    });
    const dat = packUniforms(DAT_PARAMS, {
      num_verts: this.numVerts, num_faces: this.numFaces, dt, gamma: 0.85,
      safe_radius: queryRadius * 0.45, sphere_r: sp[3], floor_y: floorY, num_capsules: this.activeCapsules,
      sphere_pos: [sp[0], sp[1], sp[2], 0],
      box_pos: [bp[0], bp[1], bp[2], bp[3]],
      box_half: [bh[0], bh[1], bh[2], 0],
      box_rot0: [r0[0], r0[1], r0[2], 0],
      box_rot1: [r1[0], r1[1], r1[2], 0],
      box_rot2: [r2[0], r2[1], r2[2], 0],
    });
    return { sim, dat };
  }

  /** Pipeline and bind groups for each stage of step_sequence.js. */
  stepStages() {
    const b = this.bgs;
    return {
      prepare: [this.pPrepare, b.prepare],
      hashClear: [this.pHashClear, b.hashClear],
      hashInsert: [this.pHashInsert, b.hashInsert],
      hashQuery: [this.pHashQuery, b.hashQuery],
      hashClearEE: [this.pHashClearEE, b.hashClearEE],
      hashInsertEE: [this.pHashInsertEE, b.hashInsertEE],
      hashQueryEE: [this.pHashQueryEE, b.hashQueryEE],
      buildIndirect: [this.pBuildIndirect, b.ind],
      datInit: [this.pDatInit, b.datInit],
      datVtPred: [this.pDatVtTrunc, b.datVtPred],
      datEePred: [this.pDatEeTrunc, b.datEePred],
      datApplyPred: [this.pDatApplyPred, b.datApplyPred],
      vertexGrad: [this.pVertexGrad, b.vertexGrad],
      elasticGrad: [this.pElasticGrad, b.elasticGrad],
      tetElastic: [this.pTetElastic, b.tetElastic],
      vtContactGrad: [this.pVtContactGrad, b.vtContactGrad],
      eeContactGrad: [this.pEeContactGrad, b.eeContactGrad],
      nedoReduce: [this.pNedoReduce, b.nedoReduce],
      nedoEncode: [this.pNedoEncode, b.nedoEncode],
      nedoRestrict: [this.pNedoRestrict, b.nedoRestrict],
      nedoCoarse1: [this.pNedoCoarse1, b.nedoCoarse1],
      superClear: [this.pSuperClear, b.superClear],
      superRestrict: [this.pSuperRestrict, b.superRestrict],
      superHop1: [this.pSuperHop1, b.superHop1],
      superHop2: [this.pSuperHop2, b.superHop2],
      superProlong: [this.pSuperProlong, b.superProlong],
      nedoCoarse2: [this.pNedoCoarse2, b.nedoCoarse2],
      nedoProlong: [this.pNedoProlong, b.nedoProlong],
      nedoUpdate: [this.pNedoUpdate, b.nedoUpdate],
      nedoFinish: [this.pNedoFinish, b.nedoFinish],
      datVt: [this.pDatVtTrunc, b.datVt],
      datEe: [this.pDatEeTrunc, b.datEe],
      datApply: [this.pDatApply, b.datApply],
      datCommitScale: [this.pDatCommitScale, b.datCommitScale],
      finishStep: [this.pFinishStep, b.finishStep],
    };
  }

  encodeStep(encoder, opts = {}) {
    if (opts.capsules) this.setCapsules(opts.capsules);
    const { sim, dat } = this.packStepUniforms(opts);
    this.device.queue.writeBuffer(this.simUniformBuf, 0, sim);
    this.device.queue.writeBuffer(this.datUniformBuf, 0, dat);

    const pass = encoder.beginComputePass();
    encodeSubsteps(pass, this.stepStages(), {
      verts: this.numVerts, faces: this.numFaces, hinges: this.numHinges, edges: this.numEdges,
      tets: this.numTets, clusters: this.numClusters, supers: this.isV3 ? this.numSupers : 0,
      substeps: opts.substeps ?? 2, iterations: opts.iterations ?? 8,
      broadphaseEvery: 4, enableEE: this.eeEnabled(opts), indirect: this.indirectBuf,
    });
    pass.end();
  }
}
