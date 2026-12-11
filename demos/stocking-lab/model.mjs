// A stylized leg last and a localized, analytic soft-fit model. Units are scene units.
export const TAU=2*Math.PI, TOP=.873, CUFF=.047, RINGS=200, SIDES=112;
const keys=[
 [0,.012,.018,.102], [.017,.081,.153,.091], [.042,.092,.169,.084],
 [.078,.082,.138,.052], [.118,.071,.078,.011], [.18,.078,.085,.000],
 [.30,.112,.114,-.017], [.41,.143,.132,-.015], [.49,.133,.126,-.010],
 [.565,.115,.120,.005], [.625,.132,.143,.008], [.74,.169,.155,.012],
 [.85,.197,.178,.012], [.965,.221,.195,.004], [1,.217,.192,0]
];
export const clamp=(n,a=0,b=1)=>Math.max(a,Math.min(b,n));
const bell=(x)=>Math.exp(-x*x);
function smooth(a,b,x){const t=clamp((x-a)/(b-a));return t*t*(3-2*t);}
export function edge(angle){return TOP+.010*Math.cos(angle)-.008*Math.sin(angle);}
function interpolate(t,c){
 const i=Math.max(0,Math.min(keys.length-2,keys.findIndex(v=>v[0]>=t)-1));
 const [a,b]=[keys[i],keys[i+1]], p=keys[Math.max(0,i-1)], q=keys[Math.min(keys.length-1,i+2)], w=b[0]-a[0], u=clamp((t-a[0])/w);
 let m=(b[c]-p[c])/(b[0]-p[0])*w,n=(q[c]-a[c])/(q[0]-a[0])*w;
 return (2*u**3-3*u*u+1)*a[c]+(u**3-2*u*u+u)*m+(-2*u**3+3*u*u)*b[c]+(u**3-u*u)*n;
}
export function displacement(t,a,tension,softness){
 const d=t-edge(a), flex=.14+.86*clamp(softness), load=clamp(tension);
 const pinch=bell((d+.012)/.026)*.74+bell((d+.032)/.024)*.26;
 const above=bell((d-.028)/.025), below=bell((d+.070)/.028);
 const angleCompliance=.84+.16*Math.sin(a+.68)**2;
 return .033*load*flex*angleCompliance*(-pinch+.47*above+.15*below)*smooth(.70,.75,t)*(1-smooth(.96,.99,t));
}
export function sectionPoint(t,a,tension,softness,offset=0){
 const rad=displacement(t,a,tension,softness)+offset;
 const c=Math.cos(a),s=Math.sin(a);
 const x=.033*Math.sin(Math.PI*t)*Math.sin(2.2*Math.PI*t);
 return [x+(interpolate(t,1)+rad)*s,t*2.45,(interpolate(t,2)+rad)*c+interpolate(t,3)];
}
export function maximumInset(tension,softness){
 let best=0;
 for(let i=0;i<64;i++){
  const a=i/64*TAU;
  for(let j=0;j<=24;j++){
   const y=edge(a)-CUFF*j/24;
   const scale=Math.hypot(Math.sin(a)*interpolate(y,1),Math.cos(a)*interpolate(y,2));
   best=Math.max(best,-displacement(y,a,tension,softness)/scale);
  }
 }
 return best;
}
