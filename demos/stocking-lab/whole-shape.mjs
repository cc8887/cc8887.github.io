import {TAU,CUFF,edge,sectionPoint,clamp} from './model.mjs';
import {makeCuff,config,LOW,C} from './native-shape.mjs?v=body2';
export const COLUMNS=C, BODY=30, ROWS=BODY+5;
const ends=[0,.012,.025,.043,.063,.087,.115,.148,.183,.22,.257,.294,.331,.368,.405,.442,.479,.516,.553,.59,.627,.664,.701,.738,.775,.812,.849,.886,.923,.962,1];
function yAt(j,a){
 const base=edge(a)-CUFF;
 return j<=BODY?ends[j]*base:base+CUFF*(j-BODY)/4;
}
export const garmentConfig={...config,
 shorteningAt:(y,t)=>{
   const u=clamp((y-2.018)/.061),w=u*u*(3-2*u);
   return .026+(.23*t-.026)*w;
 },
 stepOptions:{...config.stepOptions, cuffSupport:[130000,.012,70,2.01]}
};
export function makeStocking(){
 const lower=[0,.008,.017,.03,.042,.058,.078,.1,.118,.15,.18,.22,.26,.30,.34,.38,.41,.45,.49,.528,.565,.597,.625,.657,.686,LOW];
 return makeCuff({garment:{cols:COLUMNS,rows:ROWS,
  cloth:(i,j)=>{const a=i*TAU/COLUMNS;return sectionPoint(yAt(j,a),a,0,0,.014);},
  collider:{cols:36,rows:lower.length,point:(i,j)=>sectionPoint(lower[j],i*TAU/36,0,0)}
 }});
}
const mod=(n,d)=>((n%d)+d)%d;
export const vertexAt=(u,row)=>mod(Math.round(u*COLUMNS),COLUMNS)*ROWS+Math.round(clamp(row,0,ROWS-1));
export function clothPoint(raw,v,u){
 const x=mod(u,1)*COLUMNS,i=Math.floor(x),s=x-i;
 const h=clamp(v)*(ROWS-1),j=Math.min(ROWS-2,Math.floor(h)),f=h-j;
 const a=u*TAU;
 if(!raw){
  const y=yAt(j,a)*(1-f)+yAt(j+1,a)*f;
  return sectionPoint(y,a,0,0,.004);
 }
 const p=(c,r,k)=>raw[(mod(c,COLUMNS)*ROWS+r)*4+k];
 return [0,1,2].map(k=>{
  const interp=row=>p(i,row,k)*(1-s)+p(i+1,row,k)*s;
  return interp(j)*(1-f)+interp(j+1)*f;
 });
}
export const rowUV=j=>j/(ROWS-1);
export const cuffUV=rowUV(BODY);
const distance=(q,p,a,b)=>Math.hypot(q[4*a]-p[4*b],q[4*a+1]-p[4*b+1],q[4*a+2]-p[4*b+2]);
export function localStrain(rest,raw,id){
 const c=Math.floor(id/ROWS),j=id%ROWS;
 const neighbors=[mod(c-1,COLUMNS)*ROWS+j,mod(c+1,COLUMNS)*ROWS+j];
 if(j>0)neighbors.push(id-1);
 if(j<ROWS-1)neighbors.push(id+1);
 const stretch=neighbors.map(n=>distance(raw,raw,id,n)/Math.max(.001,distance(rest,rest,id,n))-1);
 // Use the second-largest extension: one folded/noisy edge does not punch a hole by itself.
 return Math.max(0,stretch.sort((a,b)=>b-a)[1]);
}
export function pullAt(rest,raw,id,du,dv){
 const angle=Math.floor(id/ROWS)*TAU/COLUMNS;
 const limit=id%ROWS<5?.088:.133;
 const mag=Math.min(limit,Math.hypot(du,dv));
 const tangent=clamp(du,-.17,.17)*.45;
 const axial=clamp(-dv,-.12,.12)*.34;
 const p=(raw??rest).slice(4*id,4*id+3),r=Math.max(0,mag);
 return [p[0]+Math.sin(angle)*r+Math.cos(angle)*tangent,
         p[1]+axial,
         p[2]+Math.cos(angle)*r-Math.sin(angle)*tangent];
}
export function centerAt(worldY){
 const t=clamp(worldY/2.45),p=sectionPoint(t,0,0,0),q=sectionPoint(t,Math.PI,0,0);
 return [(p[0]+q[0])*.5,(p[2]+q[2])*.5];
}
