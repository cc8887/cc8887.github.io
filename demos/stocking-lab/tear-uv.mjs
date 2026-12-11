import {clamp} from './model.mjs';
export const MAX_HOLES=10;
export const wrapU=u=>((u%1)+1)%1;
export const deltaU=(u,v)=>wrapU(u-v+.5)-.5;
export function tearGate({enabled,elapsed,dist,stretch,base=0,band}){
 return enabled&&elapsed>=2&&dist>=(band?.18:.105)&&stretch-Math.max(0,base)>=.040&&stretch>=(band?.102:.070);
}
export function stain(holes,u,v,stretch,du,dv,band){
 u=wrapU(u);
 const width=clamp(.016+.031*stretch,.020,.050)/(band?1.15:1);
 const height=clamp(.014+.042*stretch,.020,.062);
 const bend=clamp(du/(Math.abs(dv)+.055),-1.25,1.25);
 const q={u,v,width,height,bend};
 const old=holes.find(h=>Math.abs(deltaU(u,h.u))<h.width*.65&&Math.abs(v-h.v)<h.height*.65);
 if(old){
   old.width=Math.max(width,old.width);
   old.height=Math.max(height,old.height);
   return old;
 }
 if(holes.length>=MAX_HOLES)return null;
 holes.push(q);
 return q;
}
export function tornDistance(u,v,h){
 const x=deltaU(u,h.u),y=v-h.v;
 return Math.hypot((x-h.bend*.35*y)/h.width,y/h.height);
}
