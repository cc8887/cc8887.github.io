// ============================================================================
// Physics Incremental Potential Gradients + Zero-Readback VT & EE Broadphase (WGSL)
//
// Exact NeDO energy formulation + WebGPU production extensions:
//   - Inertial + gravity + soft Gaussian multi-vertex finger pinch spring
//   - Kinematic moving bone pins (per-vertex pin_targets GPU buffer)
//   - Analytical SDF colliders: Floor + Moving/Spinning Sphere + Oriented Rigid ABD Box
//     + Dynamic Capsule Set (up to 32 character limb/torso capsules in constant cache)
//   - Stable Neo-Hookean + Anisotropic Warp/Weft membrane + dihedral hinge bending
//   - Directional wind + aerodynamic lift & drag per triangle
//   - Zero-readback Spatial-Hash Broadphase for BOTH VT & EE with indirect GPU dispatch
// ============================================================================

struct SimParams {
    num_verts: u32,
    num_faces: u32,
    num_hinges: u32,
    num_edges: u32,
    dt: f32,
    gravity: f32,
    damping: f32,
    mu: f32,
    bulk: f32,
    stretch_slope: f32,
    contact_r: f32,
    contact_k: f32,
    friction: f32,
    friction_eps: f32,
    query_radius: f32,
    curv_thresh: f32,          // >0.5 => spinning sphere (omega_y = sphere_vel.y)
    pull_target: vec4<f32>,    // xyz = cursor 3D pos, w = stiffness (0 = inactive)
    pull_vertex: u32,
    max_vt_pairs: u32,
    rest_excl_r2: f32,         // Squared rest-pose exclusion radius for same-layer neighbors
    hash_table_mask: u32,      // power-of-2 - 1 (e.g. 16383)
    sphere_pos: vec4<f32>,     // xyz = center, w = radius
    sphere_vel: vec4<f32>,     // xyz = vel/omega, w = sdf_stiffness
    // Oriented Rigid ABD Box collider
    box_pos: vec4<f32>,        // xyz = center, w = active (>0.5)
    box_half: vec4<f32>,       // xyz = half extents, w = pinch_radius (e.g. 0.085)
    box_rot0: vec4<f32>,       // xyz = local X axis in world, w = box_vx
    box_rot1: vec4<f32>,       // xyz = local Y axis in world, w = box_vy
    box_rot2: vec4<f32>,       // xyz = local Z axis in world, w = box_vz
    ee_params: vec4<u32>,      // x = max_ee_pairs, y = enable_ee, z = num_capsules, w = use_pin_targets
    wind_vec: vec4<f32>,       // xyz = wind velocity (m/s), w = aero drag coeff (0 = off)
    aniso_params: vec4<f32>,   // x = warp_scale, y = weft_scale, z = aero_lift, w = floor_y
    cuff_support: vec4<f32>,  // axial guide: x = k/m, y = free travel, z = damping/m, w = minimum rest height (0 disables cutoff)
    contact_response: vec4<f32>, // x = release-only normal damping, y = compression-only test switch
};

struct Capsule {
    p0_r: vec4<f32>,           // xyz = endpoint A, w = radius
    p1_pad: vec4<f32>,         // xyz = endpoint B, w = 0
    vel: vec4<f32>,            // xyz = linear velocity, w = 0
};

struct CapsuleSet {
    count: u32,
    _p0: u32,
    _p1: u32,
    _p2: u32,
    caps: array<Capsule, 32>,
};

// Group 0: Uniforms & static mesh topology
@group(0) @binding(0) var<uniform> sim: SimParams;
@group(0) @binding(1) var<storage, read> faces: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> face_dm_area: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> face_area: array<f32>;
@group(0) @binding(4) var<storage, read> hinges: array<vec4<u32>>;
@group(0) @binding(5) var<storage, read> hinge_weight: array<f32>;
@group(0) @binding(6) var<storage, read> edges: array<vec2<u32>>;
@group(0) @binding(7) var<storage, read> rest_pos: array<vec4<f32>>; // (rx, ry, rz, layer_id)

// Group 1: Dynamic per-vertex state
@group(1) @binding(0) var<storage, read_write> pos_curr: array<vec4<f32>>;
@group(1) @binding(1) var<storage, read_write> vel_curr: array<vec4<f32>>;
@group(1) @binding(2) var<storage, read_write> inertial: array<vec4<f32>>;
@group(1) @binding(3) var<storage, read_write> candidate: array<vec4<f32>>;
@group(1) @binding(4) var<storage, read_write> grad_u32: array<atomic<u32>>;
@group(1) @binding(5) var<storage, read_write> pred_disp: array<vec4<f32>>;

// Group 2: Zero-readback self-contact broadphase (VT + EE)
@group(2) @binding(0) var<storage, read_write> hash_head: array<atomic<u32>>;
@group(2) @binding(1) var<storage, read_write> prim_next: array<u32>;
@group(2) @binding(2) var<storage, read_write> vt_pairs: array<vec2<u32>>;
@group(2) @binding(3) var<storage, read_write> pair_counts: array<atomic<u32>>; // [0]=vt, [1]=ee
@group(2) @binding(4) var<storage, read_write> ee_pairs: array<vec2<u32>>;      // [max_ee_pairs]

// Group 3: Dynamic character capsules (uniform) + kinematic moving bone pins (read-only storage)
@group(3) @binding(0) var<uniform> cap_set: CapsuleSet;
@group(3) @binding(1) var<storage, read> pin_targets: array<vec4<f32>>; // xyz = target, w > 0.5 active

fn atomicAddF32(idx: u32, delta: f32) {
    if (delta == 0.0) { return; }
    var old_bits = atomicLoad(&grad_u32[idx]);
    loop {
        let new_bits = bitcast<u32>(bitcast<f32>(old_bits) + delta);
        let res = atomicCompareExchangeWeak(&grad_u32[idx], old_bits, new_bits);
        if (res.exchanged) { break; }
        old_bits = res.old_value;
    }
}

fn add_grad_vec3(v_idx: u32, g: vec3<f32>) {
    let base = v_idx * 4u;
    atomicAddF32(base + 0u, g.x);
    atomicAddF32(base + 1u, g.y);
    atomicAddF32(base + 2u, g.z);
}

fn eval_contact_and_friction(
    gap: f32,
    normal: vec3<f32>,
    rel_disp: vec3<f32>,
    radius: f32,
    stiffness: f32,
    mu_f: f32,
    eps: f32,
    normal_response: f32,
) -> vec3<f32> {
    let pen = max(radius - gap, 0.0);
    if (pen <= 0.0) { return vec3<f32>(0.0); }
    let load = 3.0 * stiffness * pen * pen;
    var g = -(load * normal_response) * normal;
    let u_t = rel_disp - dot(rel_disp, normal) * normal;
    let s = length(u_t);
    if (s > 1.0e-8 && mu_f > 0.0) {
        let dpsi = select(1.0, (2.0 * s) / eps - (s * s) / (eps * eps), s < eps);
        g += (mu_f * load * dpsi / s) * u_t;
    }
    return g;
}

// Capsule SDF: returns vec4(nx, ny, nz, signed_distance)
fn eval_capsule_sdf(p: vec3<f32>, a: vec3<f32>, b: vec3<f32>, r: f32) -> vec4<f32> {
    let ab = b - a;
    let ab2 = dot(ab, ab);
    let t = select(0.0, clamp(dot(p - a, ab) / ab2, 0.0, 1.0), ab2 > 1.0e-10);
    let q = a + t * ab;
    let rel = p - q;
    let d = max(length(rel), 1.0e-6);
    return vec4<f32>(rel / d, d - r);
}

// Oriented Rigid ABD Box SDF: returns vec4(nx, ny, nz, signed_distance)
fn eval_box_sdf(p: vec3<f32>) -> vec4<f32> {
    let rel = p - sim.box_pos.xyz;
    let lx = dot(rel, sim.box_rot0.xyz);
    let ly = dot(rel, sim.box_rot1.xyz);
    let lz = dot(rel, sim.box_rot2.xyz);
    let lp = vec3<f32>(lx, ly, lz);
    let q = abs(lp) - sim.box_half.xyz;
    let sgn = vec3<f32>(
        select(-1.0, 1.0, lp.x >= 0.0),
        select(-1.0, 1.0, lp.y >= 0.0),
        select(-1.0, 1.0, lp.z >= 0.0)
    );
    let out_v = max(q, vec3<f32>(0.0));
    let out_d = length(out_v);
    var dist: f32;
    var ln: vec3<f32>;
    if (out_d > 1.0e-7) {
        dist = out_d;
        ln = sgn * (out_v / out_d);
    } else {
        if (q.x >= q.y && q.x >= q.z) {
            dist = q.x;
            ln = vec3<f32>(sgn.x, 0.0, 0.0);
        } else if (q.y >= q.z) {
            dist = q.y;
            ln = vec3<f32>(0.0, sgn.y, 0.0);
        } else {
            dist = q.z;
            ln = vec3<f32>(0.0, 0.0, sgn.z);
        }
    }
    let wn = normalize(ln.x * sim.box_rot0.xyz + ln.y * sim.box_rot1.xyz + ln.z * sim.box_rot2.xyz);
    return vec4<f32>(wn, dist);
}

// ============================================================================
// 1. prepare_step — Ballistic gravity predictor + kinematic bone pins
// ============================================================================
@compute @workgroup_size(64)
fn prepare_step(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= sim.num_verts) { return; }
    let p = pos_curr[i];
    let v = vel_curr[i];
    let pinned = v.w > 0.5;
    let damp = exp(-sim.damping * sim.dt);
    let y = p.xyz + (sim.dt * damp) * v.xyz;

    if (pinned) {
        var pin_tgt = p.xyz;
        if (sim.ee_params.w > 0u) {
            let pt = pin_targets[i];
            if (pt.w > 0.5) {
                pin_tgt = pt.xyz;
            }
        }
        inertial[i] = vec4<f32>(pin_tgt, p.w);
        candidate[i] = vec4<f32>(p.xyz, v.w);
        pred_disp[i] = vec4<f32>(pin_tgt - p.xyz, 1.0);
        return;
    }

    inertial[i] = vec4<f32>(y, p.w);
    var pred = y;
    pred.y -= sim.gravity * sim.dt * sim.dt;
    pred.y = max(pred.y, sim.aniso_params.w);
    if (sim.sphere_pos.w > 0.0) {
        let rel = pred - sim.sphere_pos.xyz;
        let dist = max(length(rel), 1.0e-6);
        if (dist < sim.sphere_pos.w) {
            pred = sim.sphere_pos.xyz + rel * (sim.sphere_pos.w / dist);
        }
    }
    if (sim.box_pos.w > 0.5) {
        let bs = eval_box_sdf(pred);
        if (bs.w < 0.0) {
            pred -= bs.w * bs.xyz;
        }
    }
    let ncap = min(sim.ee_params.z, 32u);
    for (var ci: u32 = 0u; ci < ncap; ci++) {
        let cap = cap_set.caps[ci];
        if (cap.p0_r.w > 0.0) {
            let cs = eval_capsule_sdf(pred, cap.p0_r.xyz, cap.p1_pad.xyz, cap.p0_r.w);
            if (cs.w < 0.0) {
                pred -= cs.w * cs.xyz;
            }
        }
    }
    candidate[i] = vec4<f32>(p.xyz, v.w);
    pred_disp[i] = vec4<f32>(pred - p.xyz, 0.0);
}

// ============================================================================
// 2. vertex_grad_sdf — Inertia + gravity + Floor/Sphere/Box/Capsules + Pinch
// ============================================================================
@compute @workgroup_size(64)
fn vertex_grad_sdf(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= sim.num_verts) { return; }

    let x = candidate[i].xyz;
    let x_prev = pos_curr[i].xyz;
    let mass = pos_curr[i].w;
    let y = inertial[i].xyz;
    let pinned_f = vel_curr[i].w;

    let inv_dt2 = 1.0 / (sim.dt * sim.dt);
    var g = (mass * inv_dt2) * (x - y);
    g.y += sim.gravity * mass;
    // The lower stocking supports the cuff axially. Layer 0 can still stretch
    // and separate radially; FEM vertices and other demos are unaffected.
    if (sim.cuff_support.x > 0.0 && rest_pos[i].w < 0.5 && (sim.cuff_support.w <= 0.0 || rest_pos[i].y > sim.cuff_support.w)) {
        let slide = x.y - rest_pos[i].y;
        let over = max(abs(slide) - sim.cuff_support.y, 0.0);
        g.y += mass * (sim.cuff_support.x * sign(slide) * over
              + sim.cuff_support.z * (x.y - x_prev.y) / sim.dt);
    }

    let eps = max(sim.friction_eps * sim.dt, 1.0e-6);

    // Floor SDF (y = floor_y)
    g += eval_contact_and_friction(
        x.y - sim.aniso_params.w, vec3<f32>(0.0, 1.0, 0.0), x - x_prev,
        sim.contact_r, sim.sphere_vel.w, sim.friction, eps, 1.0
    );

    // Sphere SDF collider
    if (sim.sphere_pos.w > 0.0) {
        let rel = x - sim.sphere_pos.xyz;
        let dist = max(length(rel), 1.0e-6);
        let n = rel / dist;
        let surf_v = select(
            sim.sphere_vel.xyz,
            cross(vec3<f32>(0.0, sim.sphere_vel.y, 0.0), rel),
            sim.curv_thresh > 0.5
        );
        let rel_u = (x - x_prev) - sim.dt * surf_v;
        g += eval_contact_and_friction(
            dist - sim.sphere_pos.w, n, rel_u,
            sim.contact_r, sim.sphere_vel.w, sim.friction, eps, 1.0
        );
    }

    // Oriented Rigid ABD Box SDF collider
    if (sim.box_pos.w > 0.5) {
        let bs = eval_box_sdf(x);
        let bvel = vec3<f32>(sim.box_rot0.w, sim.box_rot1.w, sim.box_rot2.w);
        let rel_u = (x - x_prev) - sim.dt * bvel;
        g += eval_contact_and_friction(
            bs.w, bs.xyz, rel_u,
            sim.contact_r, sim.sphere_vel.w, sim.friction, eps, 1.0
        );
    }

    // Dynamic Capsule Set (skinned character limbs/torso, up to 32 capsules)
    let ncap = min(sim.ee_params.z, 32u);
    for (var ci: u32 = 0u; ci < ncap; ci++) {
        let cap = cap_set.caps[ci];
        if (cap.p0_r.w > 0.0) {
            let cs = eval_capsule_sdf(x, cap.p0_r.xyz, cap.p1_pad.xyz, cap.p0_r.w);
            if (cs.w < sim.contact_r) {
                let rel_u = (x - x_prev) - sim.dt * cap.vel.xyz;
                g += eval_contact_and_friction(
                    cs.w, cs.xyz, rel_u,
                    sim.contact_r, sim.sphere_vel.w, sim.friction, eps, 1.0
                );
            }
        }
    }

    // Soft Gaussian multi-vertex finger pinch
    if (sim.pull_target.w > 0.0 && sim.pull_vertex < sim.num_verts) {
        let rp = rest_pos[sim.pull_vertex];
        let rv = rest_pos[i];
        if (abs(rv.w - rp.w) < 0.5) {
            // Negative radius opts into a narrow grip which preserves local rest offsets.
            let narrow_grip = sim.box_half.w < 0.0;
            let pinch_r = select(max(sim.box_half.w, 0.06), max(-sim.box_half.w, 0.022), narrow_grip);
            let r_off = rv.xyz - rp.xyz;
            let d2 = dot(r_off, r_off);
            if (d2 < pinch_r * pinch_r) {
                let sigma = pinch_r * 0.48;
                let w = exp(-d2 / (2.0 * sigma * sigma));
                let target_i = sim.pull_target.xyz + r_off * select(0.65, 1.0, narrow_grip);
                g += (sim.pull_target.w * w) * (x - target_i);
            }
        }
    }

    let base = i * 4u;
    atomicStore(&grad_u32[base + 0u], bitcast<u32>(g.x));
    atomicStore(&grad_u32[base + 1u], bitcast<u32>(g.y));
    atomicStore(&grad_u32[base + 2u], bitcast<u32>(g.z));
    atomicStore(&grad_u32[base + 3u], bitcast<u32>(pinned_f));
}

// ============================================================================
// 3. cloth_elastic_grad — Anisotropic Neo-Hookean + Wind/Aero + Hinge Bending
// ============================================================================
fn normal_deriv(n: vec3<f32>, len: f32, g: vec3<f32>) -> vec3<f32> {
    return (g - n * dot(n, g)) / len;
}

@compute @workgroup_size(64)
fn cloth_elastic_grad(@builtin(global_invocation_id) gid: vec3<u32>) {
    let idx = gid.x;

    if (idx < sim.num_faces) {
        let area = face_area[idx];
        if (area > 0.0) {
            let f = faces[idx];
            let x0 = candidate[f.x].xyz;
            let a = candidate[f.y].xyz - x0;
            let b = candidate[f.z].xyz - x0;
            let dm = face_dm_area[idx];

            let f0 = a * dm.x + b * dm.y;
            let f1 = a * dm.z + b * dm.w;
            let cr = cross(f0, f1);
            let det = dot(cr, cr);
            let ratio = sqrt(max(det, 1.0e-20));

            // Isotropic base + rest-zero anisotropic warp (u) / weft (v) fiber stiffness
            let warp_s = select(1.0, sim.aniso_params.x, sim.aniso_params.x > 0.0);
            let weft_s = select(1.0, sim.aniso_params.y, sim.aniso_params.y > 0.0);
            let base_s = min(warp_s, weft_s);
            let mu_eff = sim.mu * base_s;
            let bulk_eff = sim.bulk * base_s;
            let deriv = select(
                (bulk_eff * (ratio - 1.0) - mu_eff) / (2.0 * ratio),
                sim.stretch_slope * base_s,
                det < 1.0e-20
            );
            var p0 = area * (mu_eff * f0 + (2.0 * deriv) * cross(f1, cr));
            var p1 = area * (mu_eff * f1 + (2.0 * deriv) * cross(cr, f0));

            let ku = sim.mu * max(warp_s - base_s, 0.0);
            let kv = sim.mu * max(weft_s - base_s, 0.0);
            if (ku > 0.0) {
                let l0 = max(length(f0), 1.0e-6);
                p0 += (area * ku * (1.0 - 1.0 / l0)) * f0;
            }
            if (kv > 0.0) {
                let l1 = max(length(f1), 1.0e-6);
                p1 += (area * kv * (1.0 - 1.0 / l1)) * f1;
            }

            let g1 = p0 * dm.x + p1 * dm.z;
            let g2 = p0 * dm.y + p1 * dm.w;

            // Directional wind + aerodynamic drag & lift (gradient = -force)
            var g_aero = vec3<f32>(0.0);
            if (sim.wind_vec.w > 0.0) {
                let n_raw = cross(a, b);
                let n_len = length(n_raw);
                if (n_len > 1.0e-7) {
                    let n_hat = n_raw / n_len;
                    let cur_area = 0.5 * n_len;
                    let v_face = (vel_curr[f.x].xyz + vel_curr[f.y].xyz + vel_curr[f.z].xyz) * (1.0 / 3.0);
                    var v_rel = sim.wind_vec.xyz - v_face;
                    let v_mag = length(v_rel);
                    if (v_mag > 25.0) { v_rel *= (25.0 / v_mag); }
                    let vn = dot(v_rel, n_hat);
                    let v_tan = v_rel - vn * n_hat;
                    let f_drag = (sim.wind_vec.w * cur_area * abs(vn) * vn) * n_hat;
                    let f_lift = (sim.aniso_params.z * cur_area * min(v_mag, 25.0)) * v_tan;
                    g_aero = -(1.0 / 3.0) * (f_drag + f_lift);
                }
            }

            add_grad_vec3(f.x, -g1 - g2 + g_aero);
            add_grad_vec3(f.y, g1 + g_aero);
            add_grad_vec3(f.z, g2 + g_aero);
        }
    }

    if (idx < sim.num_hinges) {
        let hw = hinge_weight[idx];
        if (hw > 0.0) {
            let h = hinges[idx];
            let x0 = candidate[h.x].xyz;
            let x1 = candidate[h.y].xyz;
            let x2 = candidate[h.z].xyz;
            let x3 = candidate[h.w].xyz;
            let a = x2 - x0;
            let b = x3 - x0;
            let c = x3 - x1;
            let d = x2 - x1;
            let first = cross(a, b);
            let second = cross(c, d);
            let edge = x3 - x2;
            let al = length(first);
            let bl = length(second);
            let el = length(edge);
            if (al >= 1.0e-6 && bl >= 1.0e-6 && el >= 1.0e-6) {
                let n1 = first / al;
                let n2 = second / bl;
                let t = edge / el;
                let cr = cross(n1, n2);
                let ca = dot(n1, n2);
                let sa = dot(t, cr);
                let angle = atan2(sa, ca);
                let sc = hw * angle / max(ca * ca + sa * sa, 1.0e-12);
                let dc = -sa * sc;
                let ds = ca * sc;
                let g1 = normal_deriv(n1, al, dc * n2 + ds * cross(n2, t));
                let g2 = normal_deriv(n2, bl, dc * n1 + ds * cross(t, n1));
                let ge = normal_deriv(t, el, ds * cr);
                let ga = cross(b, g1);
                let gb = cross(g1, a);
                let gc = cross(d, g2);
                let gd = cross(g2, c);
                add_grad_vec3(h.x, -ga - gb);
                add_grad_vec3(h.y, -gc - gd);
                add_grad_vec3(h.z, ga + gd - ge);
                add_grad_vec3(h.w, gb + gc + ge);
            }
        }
    }
}

// ============================================================================
// 4. Zero-Readback Spatial Hash Broadphase (VT + EE, Reuses hash_head!)
// ============================================================================
fn cell_hash(c: vec3<i32>, mask: u32) -> u32 {
    let h = (bitcast<u32>(c.x) * 73856093u) ^ (bitcast<u32>(c.y) * 19349663u) ^ (bitcast<u32>(c.z) * 83492791u);
    return h & mask;
}

@compute @workgroup_size(64)
fn hash_clear(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i == 0u) {
        atomicStore(&pair_counts[0], 0u);
        atomicStore(&pair_counts[1], 0u);
    }
    if (i <= sim.hash_table_mask) {
        atomicStore(&hash_head[i], 0xffffffffu);
    }
}

@compute @workgroup_size(64)
fn hash_clear_ee(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i == 0u) {
        atomicStore(&pair_counts[1], 0u);
    }
    if (i <= sim.hash_table_mask) {
        atomicStore(&hash_head[i], 0xffffffffu);
    }
}

@compute @workgroup_size(64)
fn hash_insert_faces(@builtin(global_invocation_id) gid: vec3<u32>) {
    let f_id = gid.x;
    if (f_id >= sim.num_faces) { return; }
    let f = faces[f_id];
    if (f.w != 0u) { return; }
    let center = (candidate[f.x].xyz + candidate[f.y].xyz + candidate[f.z].xyz) * (1.0 / 3.0);
    let cell_size = max(sim.query_radius * 2.5, 0.06);
    let c = vec3<i32>(floor(center / cell_size));
    let bucket = cell_hash(c, sim.hash_table_mask);
    let prev = atomicExchange(&hash_head[bucket], f_id);
    prim_next[f_id] = prev;
}

@compute @workgroup_size(64)
fn hash_query_vt(@builtin(global_invocation_id) gid: vec3<u32>) {
    let v_id = gid.x;
    if (v_id >= sim.num_verts) { return; }
    let p = candidate[v_id].xyz;
    let rv = rest_pos[v_id];
    let cell_size = max(sim.query_radius * 2.5, 0.06);
    let base_c = vec3<i32>(floor(p / cell_size));
    let r2 = sim.query_radius * sim.query_radius;

    for (var dz: i32 = -1; dz <= 1; dz++) {
        for (var dy: i32 = -1; dy <= 1; dy++) {
            for (var dx: i32 = -1; dx <= 1; dx++) {
                let bucket = cell_hash(base_c + vec3<i32>(dx, dy, dz), sim.hash_table_mask);
                var f_id = atomicLoad(&hash_head[bucket]);
                var hops: u32 = 0u;
                while (f_id != 0xffffffffu && hops < 64u) {
                    hops++;
                    let f = faces[f_id];
                    if (v_id != f.x && v_id != f.y && v_id != f.z) {
                        let ra = rest_pos[f.x];
                        var same_nb = false;
                        if (abs(rv.w - ra.w) < 0.5) {
                            let rc = (ra.xyz + rest_pos[f.y].xyz + rest_pos[f.z].xyz) * (1.0 / 3.0);
                            let rd = rv.xyz - rc;
                            same_nb = dot(rd, rd) < sim.rest_excl_r2;
                        }
                        if (!same_nb) {
                            let a = candidate[f.x].xyz;
                            let b = candidate[f.y].xyz;
                            let c = candidate[f.z].xyz;
                            let lo = min(a, min(b, c));
                            let hi = max(a, max(b, c));
                            let gap = max(max(lo - p, p - hi), vec3<f32>(0.0));
                            if (dot(gap, gap) <= r2) {
                                let slot = atomicAdd(&pair_counts[0], 1u);
                                if (slot < sim.max_vt_pairs) {
                                    vt_pairs[slot] = vec2<u32>(v_id, f_id);
                                }
                            }
                        }
                    }
                    f_id = prim_next[f_id];
                }
            }
        }
    }
}

@compute @workgroup_size(64)
fn hash_insert_edges(@builtin(global_invocation_id) gid: vec3<u32>) {
    let e_id = gid.x;
    if (sim.ee_params.y == 0u || e_id >= sim.num_edges) { return; }
    let e = edges[e_id];
    let mid = 0.5 * (candidate[e.x].xyz + candidate[e.y].xyz);
    let cell_size = max(sim.query_radius * 2.5, 0.06);
    let c = vec3<i32>(floor(mid / cell_size));
    let bucket = cell_hash(c, sim.hash_table_mask);
    let prev = atomicExchange(&hash_head[bucket], e_id);
    prim_next[e_id] = prev;
}

@compute @workgroup_size(64)
fn hash_query_ee(@builtin(global_invocation_id) gid: vec3<u32>) {
    let e0 = gid.x;
    if (sim.ee_params.y == 0u || e0 >= sim.num_edges) { return; }
    let ea = edges[e0];
    let p0 = candidate[ea.x].xyz;
    let q0 = candidate[ea.y].xyz;
    let lo0 = min(p0, q0);
    let hi0 = max(p0, q0);
    let mid0 = 0.5 * (p0 + q0);
    let ra0 = rest_pos[ea.x];
    let rmid0 = 0.5 * (ra0.xyz + rest_pos[ea.y].xyz);
    let cell_size = max(sim.query_radius * 2.5, 0.06);
    let base_c = vec3<i32>(floor(mid0 / cell_size));
    let r2 = sim.query_radius * sim.query_radius;
    let max_ee = sim.ee_params.x;

    for (var dz: i32 = -1; dz <= 1; dz++) {
        for (var dy: i32 = -1; dy <= 1; dy++) {
            for (var dx: i32 = -1; dx <= 1; dx++) {
                let bucket = cell_hash(base_c + vec3<i32>(dx, dy, dz), sim.hash_table_mask);
                var e1 = atomicLoad(&hash_head[bucket]);
                var hops: u32 = 0u;
                while (e1 != 0xffffffffu && hops < 48u) {
                    hops++;
                    if (e0 < e1) {
                        let eb = edges[e1];
                        if (ea.x != eb.x && ea.x != eb.y && ea.y != eb.x && ea.y != eb.y) {
                            let rb0 = rest_pos[eb.x];
                            var same_nb = false;
                            if (abs(ra0.w - rb0.w) < 0.5) {
                                let rmid1 = 0.5 * (rb0.xyz + rest_pos[eb.y].xyz);
                                let rd = rmid0 - rmid1;
                                same_nb = dot(rd, rd) < sim.rest_excl_r2;
                            }
                            if (!same_nb) {
                                let p1 = candidate[eb.x].xyz;
                                let q1 = candidate[eb.y].xyz;
                                let lo1 = min(p1, q1);
                                let hi1 = max(p1, q1);
                                let gap = max(max(lo0 - hi1, lo1 - hi0), vec3<f32>(0.0));
                                if (dot(gap, gap) <= r2) {
                                    let slot = atomicAdd(&pair_counts[1], 1u);
                                    if (slot < max_ee) {
                                        ee_pairs[slot] = vec2<u32>(e0, e1);
                                    }
                                }
                            }
                        }
                    }
                    e1 = prim_next[e1];
                }
            }
        }
    }
}

// Closest point on triangle (Ericson)
fn tri_closest_bary(a: vec3<f32>, b: vec3<f32>, c: vec3<f32>, p: vec3<f32>) -> vec3<f32> {
    let ab = b - a; let ac = c - a; let ap = p - a;
    let d1 = dot(ab, ap); let d2 = dot(ac, ap);
    if (d1 <= 0.0 && d2 <= 0.0) { return vec3<f32>(1.0, 0.0, 0.0); }
    let bp = p - b;
    let d3 = dot(ab, bp); let d4 = dot(ac, bp);
    if (d3 >= 0.0 && d4 <= d3) { return vec3<f32>(0.0, 1.0, 0.0); }
    let vc = d1 * d4 - d3 * d2;
    if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
        let v = d1 / (d1 - d3);
        return vec3<f32>(1.0 - v, v, 0.0);
    }
    let cp = p - c;
    let d5 = dot(ab, cp); let d6 = dot(ac, cp);
    if (d6 >= 0.0 && d5 <= d6) { return vec3<f32>(0.0, 0.0, 1.0); }
    let vb = d5 * d2 - d1 * d6;
    if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
        let w = d2 / (d2 - d6);
        return vec3<f32>(1.0 - w, 0.0, w);
    }
    let va = d3 * d6 - d5 * d4;
    if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return vec3<f32>(0.0, 1.0 - w, w);
    }
    let denom = 1.0 / max(va + vb + vc, 1.0e-12);
    let v = vb * denom;
    let w = vc * denom;
    return vec3<f32>(1.0 - v - w, v, w);
}

// Closest parameters (s, t) in [0,1]^2 between segments (p1,q1) and (p2,q2) (Ericson 5.1.9)
fn seg_seg_closest(p1: vec3<f32>, q1: vec3<f32>, p2: vec3<f32>, q2: vec3<f32>) -> vec2<f32> {
    let d1 = q1 - p1;
    let d2 = q2 - p2;
    let r = p1 - p2;
    let a = dot(d1, d1);
    let e = dot(d2, d2);
    let f = dot(d2, r);
    var s = 0.0;
    var t = 0.0;
    if (a <= 1.0e-12 && e <= 1.0e-12) {
        return vec2<f32>(0.0, 0.0);
    }
    if (a <= 1.0e-12) {
        t = clamp(f / e, 0.0, 1.0);
    } else {
        let c = dot(d1, r);
        if (e <= 1.0e-12) {
            s = clamp(-c / a, 0.0, 1.0);
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            if (denom > 1.0e-12) {
                s = clamp((b * f - c * e) / denom, 0.0, 1.0);
            }
            t = (b * s + f) / e;
            if (t < 0.0) {
                t = 0.0;
                s = clamp(-c / a, 0.0, 1.0);
            } else if (t > 1.0) {
                t = 1.0;
                s = clamp((b - c) / a, 0.0, 1.0);
            }
        }
    }
    return vec2<f32>(s, t);
}

// ============================================================================
// 5. cloth_vt_contact_grad & cloth_ee_contact_grad (Indirect Dispatches!)
// ============================================================================
// Contact-only dissipation. Keep the original friction load and static normal
// load. Clamp the normal response to prevent adhesion or impact spikes.
fn contact_normal_response(rel_u: vec3<f32>, normal: vec3<f32>) -> f32 {
    let vn = dot(rel_u, normal) / sim.dt; // positive on separation
    let speed = select(vn, min(vn, 0.0), sim.contact_response.y > 0.5);
    return clamp(1.0 - sim.contact_response.x * speed, 0.0, 2.5);
}

@compute @workgroup_size(64)
fn cloth_vt_contact_grad(@builtin(global_invocation_id) gid: vec3<u32>) {
    let pair_idx = gid.x;
    let vt_n = atomicLoad(&pair_counts[0]);
    if (pair_idx >= vt_n) { return; }

    let pair = vt_pairs[pair_idx];
    let v_id = pair.x;
    let f = faces[pair.y];
    let p = candidate[v_id].xyz;
    let a = candidate[f.x].xyz;
    let b = candidate[f.y].xyz;
    let c = candidate[f.z].xyz;

    let bary = tri_closest_bary(a, b, c, p);
    let closest = bary.x * a + bary.y * b + bary.z * c;
    let sep = p - closest;
    let dist = length(sep);
    if (dist >= sim.contact_r || dist <= 1.0e-8) { return; }

    let normal = sep / dist;
    let rel_u = (p - pos_curr[v_id].xyz)
              - bary.x * (a - pos_curr[f.x].xyz)
              - bary.y * (b - pos_curr[f.y].xyz)
              - bary.z * (c - pos_curr[f.z].xyz);
    let eps = max(sim.friction_eps * sim.dt, 1.0e-6);
    var response = 1.0;
    if (sim.contact_response.x > 0.0 && ((rest_pos[v_id].w == 0.0) != (rest_pos[f.x].w == 0.0))) {
        response = contact_normal_response(rel_u, normal);
    }
    let force = eval_contact_and_friction(
        dist, normal, rel_u, sim.contact_r, sim.contact_k, sim.friction, eps, response
    );

    add_grad_vec3(v_id, force);
    add_grad_vec3(f.x, -bary.x * force);
    add_grad_vec3(f.y, -bary.y * force);
    add_grad_vec3(f.z, -bary.z * force);
}

@compute @workgroup_size(64)
fn cloth_ee_contact_grad(@builtin(global_invocation_id) gid: vec3<u32>) {
    let pair_idx = gid.x;
    let ee_n = atomicLoad(&pair_counts[1]);
    if (pair_idx >= ee_n) { return; }

    let pair = ee_pairs[pair_idx];
    let ea = edges[pair.x];
    let eb = edges[pair.y];
    let p1 = candidate[ea.x].xyz; let q1 = candidate[ea.y].xyz;
    let p2 = candidate[eb.x].xyz; let q2 = candidate[eb.y].xyz;

    let st = seg_seg_closest(p1, q1, p2, q2);
    let s = st.x; let t = st.y;
    let c1 = mix(p1, q1, s);
    let c2 = mix(p2, q2, t);
    let sep = c1 - c2;
    let dist = length(sep);
    if (dist >= sim.contact_r || dist <= 1.0e-8) { return; }

    let normal = sep / dist;
    let rel_u = (1.0 - s) * (p1 - pos_curr[ea.x].xyz) + s * (q1 - pos_curr[ea.y].xyz)
              - (1.0 - t) * (p2 - pos_curr[eb.x].xyz) - t * (q2 - pos_curr[eb.y].xyz);
    let eps = max(sim.friction_eps * sim.dt, 1.0e-6);
    var response = 1.0;
    if (sim.contact_response.x > 0.0 && ((rest_pos[ea.x].w == 0.0) != (rest_pos[eb.x].w == 0.0))) {
        response = contact_normal_response(rel_u, normal);
    }
    let force = eval_contact_and_friction(
        dist, normal, rel_u, sim.contact_r, sim.contact_k * 0.5, sim.friction, eps, response
    );

    add_grad_vec3(ea.x, (1.0 - s) * force);
    add_grad_vec3(ea.y, s * force);
    add_grad_vec3(eb.x, -(1.0 - t) * force);
    add_grad_vec3(eb.y, -t * force);
}
