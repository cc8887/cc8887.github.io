import {TAU,CUFF,edge,sectionPoint,clamp} from './model.mjs';
import {C,R,diagnostic,readPose} from './native-shape.mjs?v=clearance1';
export const MAX_PULL=.095, GRIP_VERTEX=R-1;
const a=0, t=edge(a);
export function pullOptions(amount,active,releaseStep=0,legacy=false){
 const target=sectionPoint(t,a,0,0, .009+clamp(amount,0,legacy?.085:MAX_PULL));
 return {damping:2.5+7.5*clamp((releaseStep-52)/17),dt:1/60,substeps:3,iterations:7,friction:.10,pinchRadius:legacy?-.034:-.042,pullVertex:GRIP_VERTEX,pullTarget:target,pullStiffness:active?(legacy?1600:1900):0};
}
export function cuffFromSolve(raw,y,a){
 const cols=(a+TAU)%TAU/TAU*C,i=Math.floor(cols),u=cols-i;
 const h=clamp(y)* (R-1),j=Math.min(R-2,Math.floor(h)),v=h-j;
 const out=[];
 for(let k=0;k<3;k++){
  const q=(x,f)=>raw[4*((x+C)%C*R+f)+k];
  function interp(row){
   const p0=q(i-1,row),p1=q(i,row),p2=q(i+1,row),p3=q(i+2,row);
   return p1+.5*u*((p2-p0)+u*(2*p0-5*p1+4*p2-p3+u*(3*p1-3*p2+p3-p0)));
  }
  out.push(interp(j)*(1-v)+interp(j+1)*v);
 }
 return out;
}
export function cuffShell(raw,shape,y,a,offset=0){
 const t=edge(a)-CUFF*(1-y), b=shape(t,a,.0034+offset);
 if(!raw)return b;
 const p=cuffFromSolve(raw,y,a);
 // Only project out of the displayed high-resolution skin; never close a solved gap.
 // For contact use the deformed skin at the simulated cuff's height, not its rest height.
 const dY=shape(t,a)[1]-2.45*t, skin=shape((p[1]-dY)/2.45,a,.0034+offset);
 const nx=Math.sin(a),nz=Math.cos(a),dr=(skin[0]-p[0])*nx+(skin[2]-p[2])*nz;
 const c=Math.max(0,dr);
 return [p[0]+c*nx+offset*nx,p[1],p[2]+c*nz+offset*nz];
}
export function sampleGrip(raw,profile){
 const y=edge(0)-.012,d=readPose(profile,y,0),p=sectionPoint(y,0,0,0);
 return {band:raw[GRIP_VERTEX*4+2],skin:p[2]+d[2],inset:diagnostic(profile).inset};
}
