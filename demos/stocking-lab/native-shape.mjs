import {makeWrap} from './physics/fixture.mjs?v=3';
import {TAU,CUFF,edge,sectionPoint,clamp} from './model.mjs';
export const N=7, H=11, LOW=.715, HIGH=.991, C=32, R=5;
const mid=(N-1)/2, at=j=>LOW+j*(HIGH-LOW)/(H-1);
function polar(i,k){
 const x=(i-mid)/mid,z=(k-mid)/mid;
 if(!x&&!z)return [0,0];
 let r,a;
 if(Math.abs(z)>=Math.abs(x)){r=z;a=Math.PI/4*x/z;}
 else{r=x;a=Math.PI/2-Math.PI/4*z/x;}
 if(r<0){r=-r;a+=Math.PI;}
 return [r,(a+TAU)%TAU];
}
function stepY(y,a){
 const t=Math.sin(Math.PI*(y-LOW)/(HIGH-LOW));
 return y+(edge(a)-.873)*Math.max(0,t)**2;
}
function pt(i,j,k){
 const [r,a]=polar(i,k),y=stepY(at(j),a);
 const p=sectionPoint(y,a,0,0),q=sectionPoint(y,a+Math.PI,0,0);
 return [p[0]*r+(1-r)*(p[0]+q[0])*.5,p[1],p[2]*r+(1-r)*(p[2]+q[2])*.5];
}
export const DEFAULT_SOFT=.60;
const stepOptions={damping:10,mu:445,ka:615,contactRadius:.009,queryRadius:.039,contactStiffness:21000,friction:.32,iterations:6,cuffSupport:[130000,.012,70,0]};
export const config={shortening:.23,stiffness:s=>1.85-1.52*clamp(s),stepOptions};

// A compact anchored deep core with a stiffer transition layer. Depth is
// measured in the FEM cross-section, not on the visible skin or the cuff.
const localDepth=(i,k)=>Math.hypot((i-mid)/mid,(k-mid+.30)/mid);
const softStep=x=>{const f=clamp(x);return f*f*(3-2*f);};
export function makeCuff({layered=true,garment=null}={}){
 const mesh=makeWrap({cols:C,rows:R,cloth:(i,j)=>{
  const a=TAU*i/C,y=edge(a)-CUFF*(1-j/(R-1));
  return sectionPoint(y,a,0,0,.014);
 },body:{nx:N,ny:H,nz:N,sizeX:.43,sizeY:.68,sizeZ:.38,center:[0,2.1,0],E_outer:425,E_core:425,nu:layered?.40:.43,density:40,tilt:[0,0,0]},
 point:pt,pin:(i,j,k)=>j===0||j===H-1||(layered?localDepth(i,k)<.38:(i===mid&&k===mid)),...garment});
 if(layered){
  const {v0}=mesh.split[0];
  for(let t=0;t<mesh.tets.length;t+=4){
   let i=0,k=0;
   for(let g=0;g<4;g++){
    const p=mesh.tets[t+g]-v0;
    i+=Math.floor(p/(H*N))*.25;k+=(p%N)*.25;
   }
   const depth=localDepth(i,k);
   const support=1+3.4*(1-softStep((depth-.36)/.52));
   mesh.tetMat[t+1]*=support;mesh.tetMat[t+2]*=support;
  }
 }
 return mesh;
}
const ring=[];
for(let i=0;i<N;i++)for(let k=0;k<N;k++)if(!i||!k||i===N-1||k===N-1)ring.push({i,k,a:polar(i,k)[1]});
ring.sort((x,y)=>x.a-y.a);
export const profileSize=ring.length*H*3;
export function extract(mesh,pose){
 const d=new Float32Array(profileSize), off=mesh.split[0].v0;
 for(let j=0;j<H;j++)for(let q=0;q<ring.length;q++){
  const {i,k}=ring[q],id=4*(off+i*H*N+j*N+k),b=(j*ring.length+q)*3;
  for(let g=0;g<3;g++)d[b+g]=pose[id+g]-mesh.positions[id+g];
 }
 return d;
}
function smoothSample(x){return x*x*(3-2*x);}
export function readPose(d,t,a){
 if(!d||t<=LOW||t>=HIGH)return [0,0,0];
 const a0=(a+TAU)%TAU;let q=ring.findIndex(x=>x.a>a0)-1;if(q<0)q=ring.length-1;
 const m=(q+1)%ring.length,v=(a0-ring[q].a+(a0<ring[q].a?TAU:0))/(ring[m].a-ring[q].a+(m===0?TAU:0));
 // Undo the mild slant of the local FEM grid when sampling against the render mesh.
 const u=(clamp(t-(edge(a)-.873)*Math.sin(Math.PI*(t-LOW)/(HIGH-LOW))**2,LOW,HIGH)-LOW)/(HIGH-LOW)*(H-1);
 const j=Math.min(H-2,Math.floor(u)), f=u-j;
 function interp(k,g){
  const p=i=>d[(Math.max(0,Math.min(H-1,i))*ring.length+k)*3+g];
  const x=p(j),y=p(j+1),t0=(y-p(j-1))*.5,t1=(p(j+2)-x)*.5;
  const S=smoothSample(f);
  return x*(1-S)+y*S+t0*f*(1-f)**2-t1*f*f*(1-f);
 }
 return [0,1,2].map(g=>interp(q,g)*(1-v)+interp(m,g)*v);
}
export function diagnostic(d){
 let min=0,upper=0;
 for(let i=0;i<48;i++){
  const a=i/48*TAU, radial=y=>{const p=readPose(d,y,a);return p[0]*Math.sin(a)+p[2]*Math.cos(a);};
  for(let j=0;j<10;j++)min=Math.min(min,radial(edge(a)-CUFF*j/9));
  for(let j=0;j<9;j++)upper=Math.max(upper,radial(edge(a)+.01+.01*j));
 }
 return {inset:-min,upper};
}
