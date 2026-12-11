import {CUFF,edge} from './model.mjs';
import {cuffFromSolve,cuffShell} from './pull.mjs?v=clearance1';
export const DROP=.034, SLEEVE_ROWS=18;
export function stockingLayers(raw,shape,guard){
 function cuff(y,a,offset=0){
  if(!raw||!guard)return cuffShell(raw,shape,y,a,offset);
  const p=cuffFromSolve(raw,y,a);
  p[0]+=Math.sin(a)*offset;p[2]+=Math.cos(a)*offset;
  return guard.outside(p,.004+offset);
 }
 function sleeve(y,a){
  const t=edge(a)-CUFF, p=shape(t-DROP+y*DROP,a,.0021);
  const restTop=shape(t,a,.0021), freeTop=cuff(0,a);
  const w=y*y*(3-2*y);
  const q=p.map((x,k)=>x+(freeTop[k]-restTop[k])*w);
  return raw&&guard?guard.outside(q):q;
 }
 return {cuff,sleeve};
}
