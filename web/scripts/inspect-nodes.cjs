const fs=require('fs');const p='f:/智慧校园工作区/2026-11-20/bim-gis-campus-plan/web/public/models/B01';
const f=fs.readdirSync(p).filter(x=>x.endsWith('.gltf'))[0];
const j=JSON.parse(fs.readFileSync(p+'/'+f,'utf8'));
console.log('file',f);
console.log('scenes',JSON.stringify(j.scenes));
console.log('nodes',JSON.stringify((j.nodes||[]).slice(0,6),null,1));
