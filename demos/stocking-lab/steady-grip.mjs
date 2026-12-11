import {pullAt} from './whole-shape.mjs';
// Filter pointer intent at solver steps, not render frames. Releasing the grab
// bypasses this filter entirely, so the spring force still vanishes immediately.
export const smoothPull=(previous,target)=>previous+(target-previous)*.42;
export function stableHold(rest,g){
 g.sx=smoothPull(g.sx??0,g.du);
 g.sy=smoothPull(g.sy??0,g.dv);
 return {dt:1/60,damping:11,substeps:3,iterations:7,friction:.16,
  pinchRadius:-.062,pullVertex:g.id,pullTarget:pullAt(rest,g.origin,g.id,g.sx,g.sy),pullStiffness:1750};
}
