const fs=require('fs');const p='f:/智慧校园工作区/2026-11-20/bim-gis-campus-plan/web/public/models/B01';
let mn=[1e9,1e9,1e9],mx=[-1e9,-1e9,-1e9];let tris=0;
for(const f of fs.readdirSync(p).filter(x=>x.endsWith('.gltf'))){
  const j=JSON.parse(fs.readFileSync(p+'/'+f,'utf8'));
  const accs=j.accessors||[];
  for(const m of j.meshes||[]) for(const pr of m.primitives||[]){
    const ai=pr.attributes&&pr.attributes.POSITION; if(ai==null) continue;
    const a=accs[ai]; if(!a||!a.min) continue;
    for(let i=0;i<3;i++){mn[i]=Math.min(mn[i],a.min[i]);mx[i]=Math.max(mx[i],a.max[i]);}
    if(pr.indices!=null&&accs[pr.indices]) tris+=accs[pr.indices].count/3;
  }
}
console.log('min',mn.map(v=>v.toFixed(2)).join(','));
console.log('max',mx.map(v=>v.toFixed(2)).join(','));
console.log('size',mx.map((v,i)=>(v-mn[i]).toFixed(2)).join(','));
console.log('triangles',Math.round(tris));
