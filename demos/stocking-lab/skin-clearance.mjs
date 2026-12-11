// Project only inward samples against the actual visible skin triangles.
// The height/angle bins are a broad phase, not an approximation of the surface.
const TAU=2*Math.PI, ANG=64, DY=.032, Y0=1.58, NY=32, CZ=.008;
const mod=(x,n)=>((x%n)+n)%n;
const cell=a=>Math.floor(a/TAU*ANG);
const ybin=y=>Math.max(0,Math.min(NY-1,Math.floor((y-Y0)/DY)));
const around=(a,anchor)=>anchor+mod(a-anchor+Math.PI,TAU)-Math.PI;
export const LAYER_CLEARANCE=.0040;
export function skinClearance(rings,sides){
 const n=sides+1, start=Math.floor(rings*.67);
 const bins=Array.from({length:ANG*NY},()=>[]);
 const phi=new Float32Array((rings+1)*n);
 let xyz=null;
 function insert(A,B,C){
  const a=phi[A],b=around(phi[B],a),c=around(phi[C],a);
  const lo=cell(Math.min(a,b,c)-1e-6),hi=cell(Math.max(a,b,c)+1e-6);
  const y0=xyz[3*A+1],y1=xyz[3*B+1],y2=xyz[3*C+1];
  for(let y=ybin(Math.min(y0,y1,y2)-1e-6),end=ybin(Math.max(y0,y1,y2)+1e-6);y<=end;y++)
   for(let j=lo;j<=hi;j++)bins[y*ANG+mod(j,ANG)].push(A*3,B*3,C*3);
 }
 function update(positions){
  xyz=positions;
  for(const b of bins)b.length=0;
  for(let v=start*n;v<phi.length;v++)phi[v]=Math.atan2(xyz[3*v],xyz[3*v+2]-CZ);
  for(let j=start;j<rings;j++)for(let i=0;i<sides;i++){
   const k=j*n+i;
   insert(k,k+1,k+n);insert(k+1,k+1+n,k+n);
  }
 }
 function hit(x,y,z){
  const ax=x, az=z-CZ, r=Math.hypot(ax,az);
  if(!xyz||r<1e-7)return 0;
  const sx=ax/r,sz=az/r, angle=Math.atan2(sx,sz);
  const q=bins[ybin(y)*ANG+mod(cell(angle),ANG)];
  let rr=0;
  for(let i=0;i<q.length;i+=3){
   const a=q[i],b=q[i+1],c=q[i+2];
   const ay=xyz[a+1]-y,by=xyz[b+1]-y,cy=xyz[c+1]-y;
   if(Math.min(ay,by,cy)>1e-7||Math.max(ay,by,cy)<-1e-7)continue;
   const at=xyz[a]*sz-(xyz[a+2]-CZ)*sx,bt=xyz[b]*sz-(xyz[b+2]-CZ)*sx,ct=xyz[c]*sz-(xyz[c+2]-CZ)*sx;
   if(Math.min(at,bt,ct)>1e-7||Math.max(at,bt,ct)<-1e-7)continue;
   const uy=by-ay,vy=cy-ay,ut=bt-at,vt=ct-at,det=uy*vt-ut*vy;
   if(Math.abs(det)<1e-11)continue;
   const w1=(at*vy-ay*vt)/det,w2=(ay*ut-at*uy)/det;
   if(w1<-1e-5||w2<-1e-5||w1+w2>1+1e-5)continue;
   const d=(1-w1-w2)*(xyz[a]*sx+(xyz[a+2]-CZ)*sz)
     +w1*(xyz[b]*sx+(xyz[b+2]-CZ)*sz)+w2*(xyz[c]*sx+(xyz[c+2]-CZ)*sz);
   rr=Math.max(rr,d);
  }
  return rr;
 }
 return {
  update,
  distance(p){const r=Math.hypot(p[0],p[2]-CZ), h=hit(...p);return h?r-h:Infinity;},
  outside(p,clearance=LAYER_CLEARANCE){
   const h=hit(...p);
   if(!h)return p;
   const r=Math.hypot(p[0],p[2]-CZ),m=(h+clearance)/r;
   if(m<=1)return p; // Preserve a genuine gap when pulled open.
   return [p[0]*m,p[1],CZ+(p[2]-CZ)*m];
  }
 };
}
