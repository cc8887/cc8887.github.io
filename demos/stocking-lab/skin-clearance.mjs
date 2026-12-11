// Project only inward samples against the actual visible skin triangles.
// The height/angle bins are a broad phase, not an approximation of the surface.
const TAU=2*Math.PI, ANG=64, DY=.032, Y0=1.58, NY=32, CZ=.008;
const mod=(x,n)=>((x%n)+n)%n;
const cell=a=>Math.floor(a/TAU*ANG);
const ybin=y=>Math.max(0,Math.min(NY-1,Math.floor((y-Y0)/DY)));
const around=(a,anchor)=>anchor+mod(a-anchor+Math.PI,TAU)-Math.PI;
export const LAYER_CLEARANCE=.0040;
export function skinClearance(rings,sides,{centerAt=null}={}){
 const n=sides+1, start=centerAt?0:Math.floor(rings*.67);
 const binY=centerAt?(y=>Math.max(0,Math.min(79,Math.floor(y/DY)))):ybin;
 const bins=Array.from({length:ANG*(centerAt?80:NY)},()=>[]);
 const center=y=>centerAt?centerAt(y):[0,CZ];
 const phi=new Float32Array((rings+1)*n);
 let xyz=null;
 function insert(A,B,C){
  const a=phi[A],b=around(phi[B],a),c=around(phi[C],a);
  const pad=centerAt?1:0;
  const lo=cell(Math.min(a,b,c)-1e-6)-pad,hi=cell(Math.max(a,b,c)+1e-6)+pad;
  const y0=xyz[3*A+1],y1=xyz[3*B+1],y2=xyz[3*C+1];
  for(let y=binY(Math.min(y0,y1,y2)-1e-6),end=binY(Math.max(y0,y1,y2)+1e-6);y<=end;y++)
   for(let j=lo;j<=hi;j++)bins[y*ANG+mod(j,ANG)].push(A*3,B*3,C*3);
 }
 function update(positions){
  xyz=positions;
  for(const b of bins)b.length=0;
  for(let j=start;j<=rings;j++){
   const w=j*n,[cx,cz]=center(xyz[w*3+1]);
   for(let i=0;i<n;i++){const v=w+i;phi[v]=Math.atan2(xyz[3*v]-cx,xyz[3*v+2]-cz);}
  }
  for(let j=start;j<rings;j++)for(let i=0;i<sides;i++){
   const k=j*n+i;
   insert(k,k+1,k+n);insert(k+1,k+1+n,k+n);
  }
 }
 function hit(x,y,z){
  const [cx,cz]=center(y),ax=x-cx,az=z-cz,r=Math.hypot(ax,az);
  if(!xyz||r<1e-7)return 0;
  const sx=ax/r,sz=az/r, angle=Math.atan2(sx,sz);
  const q=bins[binY(y)*ANG+mod(cell(angle),ANG)];
  let rr=0;
  for(let i=0;i<q.length;i+=3){
   const a=q[i],b=q[i+1],c=q[i+2];
   const ay=xyz[a+1]-y,by=xyz[b+1]-y,cy=xyz[c+1]-y;
   if(Math.min(ay,by,cy)>1e-7||Math.max(ay,by,cy)<-1e-7)continue;
   const at=(xyz[a]-cx)*sz-(xyz[a+2]-cz)*sx,bt=(xyz[b]-cx)*sz-(xyz[b+2]-cz)*sx,ct=(xyz[c]-cx)*sz-(xyz[c+2]-cz)*sx;
   if(Math.min(at,bt,ct)>1e-7||Math.max(at,bt,ct)<-1e-7)continue;
   const uy=by-ay,vy=cy-ay,ut=bt-at,vt=ct-at,det=uy*vt-ut*vy;
   if(Math.abs(det)<1e-11)continue;
   const w1=(at*vy-ay*vt)/det,w2=(ay*ut-at*uy)/det;
   if(w1<-1e-5||w2<-1e-5||w1+w2>1+1e-5)continue;
   const d=(1-w1-w2)*((xyz[a]-cx)*sx+(xyz[a+2]-cz)*sz)
     +w1*((xyz[b]-cx)*sx+(xyz[b+2]-cz)*sz)+w2*((xyz[c]-cx)*sx+(xyz[c+2]-cz)*sz);
   rr=Math.max(rr,d);
  }
  return rr;
 }
 return {
  update,
  distance(p){const [cx,cz]=center(p[1]),r=Math.hypot(p[0]-cx,p[2]-cz),h=hit(...p);return h?r-h:Infinity;},
  outside(p,clearance=LAYER_CLEARANCE){
   const h=hit(...p);
   if(!h)return p;
   const [cx,cz]=center(p[1]),r=Math.hypot(p[0]-cx,p[2]-cz);
   if(r<1e-7)return p;
   const m=(h+clearance)/r;
   if(m<=1)return p; // Preserve a genuine gap when pulled open.
   return [cx+(p[0]-cx)*m,p[1],cz+(p[2]-cz)*m];
  }
 };
}
