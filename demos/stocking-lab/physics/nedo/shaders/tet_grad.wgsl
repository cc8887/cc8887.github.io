// ============================================================================
// Volumetric Stable Neo-Hookean Tetrahedral Elasticity Gradient (WGSL)
//
// Exact Smith et al. (2018) Stable Neo-Hookean energy matching train_tiny_nedo_v2.py:
//   Psi(F) = 0.5 * mu * (||F||_F^2 - 3) + 0.5 * lam * (J - 1 - mu/lam)^2 - 0.5 * mu^2 / lam
//   P(F)   = mu * F + lam * (J - 1 - mu/lam) * dJ/dF
// Supports arbitrary per-tet heterogeneous (mu, lam) stiffness contrasts (e.g. 50:1)!
// Uses only 5 storage buffers (<= 8 guaranteed WebGPU limit).
// ============================================================================

struct TetParams {
    num_tets: u32,
    _p0: u32,
    _p1: u32,
    _p2: u32,
};

@group(0) @binding(0) var<uniform> tp: TetParams;
@group(0) @binding(1) var<storage, read> tets: array<vec4<u32>>;        // (v0, v1, v2, v3)
@group(0) @binding(2) var<storage, read> tet_dm_inv: array<vec4<f32>>;  // 3 vec4/tet: rows 0,1,2 of Dm^-1
@group(0) @binding(3) var<storage, read> tet_mat: array<vec4<f32>>;     // (vol, mu, lam, pad)
@group(0) @binding(4) var<storage, read> candidate: array<vec4<f32>>;   // [N]
@group(0) @binding(5) var<storage, read_write> grad_u32: array<atomic<u32>>;

fn atomicAddF32_tet(idx: u32, delta: f32) {
    if (delta == 0.0) { return; }
    var old_bits = atomicLoad(&grad_u32[idx]);
    loop {
        let new_bits = bitcast<u32>(bitcast<f32>(old_bits) + delta);
        let res = atomicCompareExchangeWeak(&grad_u32[idx], old_bits, new_bits);
        if (res.exchanged) { break; }
        old_bits = res.old_value;
    }
}

fn add_tet_grad(v_idx: u32, g: vec3<f32>) {
    let base = v_idx * 4u;
    atomicAddF32_tet(base + 0u, g.x);
    atomicAddF32_tet(base + 1u, g.y);
    atomicAddF32_tet(base + 2u, g.z);
}

@compute @workgroup_size(64)
fn tet_elastic_grad(@builtin(global_invocation_id) gid: vec3<u32>) {
    let ti = gid.x;
    if (ti >= tp.num_tets) { return; }

    let t = tets[ti];
    let x0 = candidate[t.x].xyz;
    let d1 = candidate[t.y].xyz - x0;
    let d2 = candidate[t.z].xyz - x0;
    let d3 = candidate[t.w].xyz - x0;

    // Rows of Dm^-1: r0=(m00,m01,m02), r1=(m10,m11,m12), r2=(m20,m21,m22)
    let r0 = tet_dm_inv[ti * 3u + 0u].xyz;
    let r1 = tet_dm_inv[ti * 3u + 1u].xyz;
    let r2 = tet_dm_inv[ti * 3u + 2u].xyz;

    // F = Ds * Dm^-1 -> columns f0, f1, f2
    let f0 = d1 * r0.x + d2 * r1.x + d3 * r2.x;
    let f1 = d1 * r0.y + d2 * r1.y + d3 * r2.y;
    let f2 = d1 * r0.z + d2 * r1.z + d3 * r2.z;

    let c0 = cross(f1, f2);
    let c1 = cross(f2, f0);
    let c2 = cross(f0, f1);
    let J = dot(f0, c0);

    let mat = tet_mat[ti];
    let vol = mat.x;
    let mu = mat.y;
    let lam = mat.z;
    let scale_j = lam * (J - 1.0 - mu / max(lam, 1.0e-6));

    // First Piola-Kirchhoff stress columns p0, p1, p2
    let p0 = vol * (mu * f0 + scale_j * c0);
    let p1 = vol * (mu * f1 + scale_j * c1);
    let p2 = vol * (mu * f2 + scale_j * c2);

    // Nodal gradients: G = P * Dm^-T -> g_k = p0 * r_k.x + p1 * r_k.y + p2 * r_k.z
    let g1 = p0 * r0.x + p1 * r0.y + p2 * r0.z;
    let g2 = p0 * r1.x + p1 * r1.y + p2 * r1.z;
    let g3 = p0 * r2.x + p1 * r2.y + p2 * r2.z;

    add_tet_grad(t.x, -g1 - g2 - g3);
    add_tet_grad(t.y, g1);
    add_tet_grad(t.z, g2);
    add_tet_grad(t.w, g3);
}
