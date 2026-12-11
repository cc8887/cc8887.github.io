/**
 * GPU uniform layouts shared by every WebGPU front end (`engine.js`, `demo.js`).
 *
 * Each layout lists the fields of a WGSL struct in declaration order, under their WGSL
 * names. Offsets follow WGSL's uniform layout rules (scalars align to 4 bytes, vec4 to 16),
 * and `tests/uniforms.test.mjs` checks every table against the struct in the shader, so a
 * field added to a shader without a matching change here fails CI.
 *
 * `packUniforms` writes a plain object keyed by those names. Every field must be present and
 * no other key is accepted, so a caller cannot silently leave a field out or misspell one.
 * Values and defaults stay with the callers: this module only decides where bytes go.
 */

/** @typedef {"u32" | "f32" | "vec4u" | "vec4f"} UniformType */
/** @typedef {{ name: string, type: UniformType, offset: number }} UniformField */
/** @typedef {{ name: string, shader: string, size: number, fields: UniformField[] }} UniformLayout */

const SIZE = { u32: 4, f32: 4, vec4u: 16, vec4f: 16 };
const ALIGN = { u32: 4, f32: 4, vec4u: 16, vec4f: 16 };

/**
 * @param {string} name     WGSL struct name
 * @param {string} shader   file under shaders/ that declares it
 * @param {number} size     size of the uniform buffer the struct is written into
 * @param {[string, UniformType][]} fields
 * @returns {UniformLayout}
 */
function layout(name, shader, size, fields) {
  let offset = 0;
  const out = fields.map(([fieldName, type]) => {
    offset = Math.ceil(offset / ALIGN[type]) * ALIGN[type];
    const f = { name: fieldName, type, offset };
    offset += SIZE[type];
    return f;
  });
  if (offset > size) throw new Error(`${name}: fields need ${offset} bytes, buffer has ${size}`);
  return Object.freeze({ name, shader, size, fields: Object.freeze(out) });
}

/** `SimParams` in shaders/physics_grad.wgsl: one per step, read by every physics pass. */
export const SIM_PARAMS = layout("SimParams", "physics_grad.wgsl", 272, [
  ["num_verts", "u32"], ["num_faces", "u32"], ["num_hinges", "u32"], ["num_edges", "u32"],
  ["dt", "f32"], ["gravity", "f32"], ["damping", "f32"], ["mu", "f32"],
  ["bulk", "f32"], ["stretch_slope", "f32"], ["contact_r", "f32"], ["contact_k", "f32"],
  ["friction", "f32"], ["friction_eps", "f32"], ["query_radius", "f32"], ["curv_thresh", "f32"],
  ["pull_target", "vec4f"],
  ["pull_vertex", "u32"], ["max_vt_pairs", "u32"], ["rest_excl_r2", "f32"], ["hash_table_mask", "u32"],
  ["sphere_pos", "vec4f"], ["sphere_vel", "vec4f"],
  ["box_pos", "vec4f"], ["box_half", "vec4f"], ["box_rot0", "vec4f"], ["box_rot1", "vec4f"], ["box_rot2", "vec4f"],
  ["ee_params", "vec4u"], ["wind_vec", "vec4f"], ["aniso_params", "vec4f"], ["cuff_support", "vec4f"],
]);

/** `DatParams` in shaders/planar_dat.wgsl: Planar-DAT step truncation. */
export const DAT_PARAMS = layout("DatParams", "planar_dat.wgsl", 128, [
  ["num_verts", "u32"], ["num_faces", "u32"], ["dt", "f32"], ["gamma", "f32"],
  ["safe_radius", "f32"], ["sphere_r", "f32"], ["floor_y", "f32"], ["num_capsules", "u32"],
  ["sphere_pos", "vec4f"], ["box_pos", "vec4f"], ["box_half", "vec4f"],
  ["box_rot0", "vec4f"], ["box_rot1", "vec4f"], ["box_rot2", "vec4f"],
]);

/**
 * Pack `values` (keyed by WGSL field name) into a new ArrayBuffer of `layout.size` bytes.
 * Bytes not covered by a field are zero. Each value, and each vector component, is stored
 * exactly as a Uint32Array / Float32Array element assignment stores it, so `undefined`
 * becomes NaN in a float field and 0 in an integer one, as in the inline packing this replaced.
 * @param {UniformLayout} layout
 * @param {Record<string, number | ArrayLike<number>>} values
 * @returns {ArrayBuffer}
 */
export function packUniforms(layout, values) {
  const buf = new ArrayBuffer(layout.size);
  const u32 = new Uint32Array(buf), f32 = new Float32Array(buf);
  for (const key of Object.keys(values)) {
    if (!layout.fields.some((f) => f.name === key)) throw new Error(`${layout.name} has no field "${key}"`);
  }
  for (const { name, type, offset } of layout.fields) {
    if (!Object.hasOwn(values, name)) throw new Error(`${layout.name}.${name} is missing`);
    const v = values[name];
    const i = offset / 4;
    const dst = type === "u32" || type === "vec4u" ? u32 : f32;
    if (type === "u32" || type === "f32") {
      if (typeof v !== "number" && v !== undefined) throw new Error(`${layout.name}.${name} must be a number`);
      dst[i] = v;
    } else {
      if (v === null || typeof v !== "object" || v.length !== 4) throw new Error(`${layout.name}.${name} must have 4 components`);
      dst[i] = v[0]; dst[i + 1] = v[1]; dst[i + 2] = v[2]; dst[i + 3] = v[3];
    }
  }
  return buf;
}
