import type { StarNode } from "./LoomStarProjection.js";
import { createInitialStarMapSimState, seedStarMapPositions, stepStarMapPhysics,
  type StarMapGraphData, type StarMapSimState, TIER_RADIUS } from "./LoomStarMapRenderer.js";

type Graph = StarMapGraphData & { focusId: string | null };
export const emptyCamera = { zoom:1, x:0, y:0 };
export type Camera = typeof emptyCamera;

// Settle the graph before painting. Use the same simulation for small and
// large catalogs. A static scene at rest needs neither a timer nor an RAF loop.
export function starLayout(graph:Graph, width:number, height:number) {
  const sim=createInitialStarMapSimState();
  const mode=graph.focusId?"focus":"panorama";
  sim.width=width;
  sim.height=height;
  seedStarMapPositions(sim,graph.nodes,mode,true);
  for(let i=0;i<180;i++) stepStarMapPhysics(sim,graph,mode,graph.focusId);
  const all=[...sim.positions.values()];
  const focused=graph.focusId && sim.positions.get(graph.focusId);
  if (!all.length) return sim;
  const ranges=(values:number[])=>{
    const min=Math.min(...values),max=Math.max(...values);
    return {middle:(min+max)/2,extent:Math.max((max-min)/2,1)};
  };
  const rx=Math.max(38,width/2-82),ry=Math.max(48,height/2-51);
  sim.zoom=1;
  if (focused) {
    // Preserve the angular order of related records from the simulation.
    // Elliptic orbits give labels room on wide and split-screen displays.
    const groups=[["star"],["planet"],["satellite","comet"]]
      .map(tiers=>graph.nodes.filter(n=>tiers.includes(n.effectiveTier)))
      .filter(nodes=>nodes.length);
    const angle=(id:string)=>{
      const p=sim.positions.get(id)!;
      return Math.atan2(p.y,p.x);
    };
    for (const [index,nodes] of groups.entries()) {
      const ratio=(index+1.35)/(groups.length+.35);
      const sorted=nodes.slice().sort((a,b)=>angle(a.id)-angle(b.id));
      const diff=sorted.map((n,i)=>angle(n.id)-i*Math.PI*2/sorted.length);
      const offset=Math.atan2(diff.reduce((s,x)=>s+Math.sin(x),0),diff.reduce((s,x)=>s+Math.cos(x),0));
      for (const [i,n] of sorted.entries()) {
        const a=offset+i*Math.PI*2/nodes.length;
        const p=sim.positions.get(n.id)!;
        p.x=rx*ratio*Math.cos(a);
        p.y=ry*ratio*Math.sin(a);
      }
    }
    focused.x=focused.y=0;
  } else {
    const x=ranges(all.map(p=>p.x)), y=ranges(all.map(p=>p.y));
    const sx=rx/x.extent,sy=ry/y.extent;
    const uniform=Math.min(sx,sy);
    for(const p of all) {
      p.x=(p.x-x.middle)*Math.min(sx,uniform*3.5,2.8);
      p.y=(p.y-y.middle)*Math.min(sy,uniform*1.14,2.8);
    }
  }
  // Keep neighboring targets independently operable. The inspection panel
  // changes available width and should never cover a selected star.
  for (let pass=0;pass<24;pass++) {
    const dist=graph.nodes.length>36?33:graph.nodes.length>20?45:58;
    for(let i=0;i<all.length;i++) for(let j=i+1;j<all.length;j++) {
      const a=all[i], b=all[j];
      const dx=(b.x-a.x)*sim.zoom,dy=(b.y-a.y)*sim.zoom;
      const d=Math.hypot(dx,dy);
      if (d>=dist) continue;
      const scale=(dist-d)/(2*(d||1)*sim.zoom);
      if (a!==focused) { a.x-=(dx||0.3)*scale; a.y-=(dy||1)*scale; }
      if (b!==focused) { b.x+=(dx||0.3)*scale; b.y+=(dy||1)*scale; }
    }
    for (const p of all) {
      const clamp=(v:number,n:number)=>Math.max(-n,Math.min(n,v));
      p.x=clamp(p.x,Math.max(20,width/2-40)/sim.zoom);
      p.y=clamp(p.y,Math.max(20,height/2-35)/sim.zoom);
    }
  }
  return sim;
}

export function zoomAt(camera:Camera,next:number,x=0,y=0) {
  const zoom=Math.max(.45,Math.min(3.5,next)), k=zoom/camera.zoom;
  return {zoom,x:x-(x-camera.x)*k,y:y-(y-camera.y)*k};
}

export function screenGraph(layout:StarMapSimState,camera:Camera,hoveredId:string|null,dragged:Map<string,{x:number;y:number}>) {
  const positions=new Map(layout.positions);
  for(const [id,point] of dragged) if(positions.has(id)) positions.set(id,{...point,vx:0,vy:0});
  return {...layout,positions,panX:camera.x,panY:camera.y,zoom:layout.zoom*camera.zoom,hoveredId};
}

export function nodePositions(nodes:StarNode[],sim:StarMapSimState,spot:string|null) {
  const points=nodes.map(node=>{
    const p=sim.positions.get(node.id)!;
    const radius=TIER_RADIUS[node.effectiveTier]*Math.max(.76,Math.min(1.25,sim.zoom));
    const x=p.x*sim.zoom+sim.width/2+sim.panX, y=p.y*sim.zoom+sim.height/2+sim.panY;
    return {node,x,y,radius};
  });
  type Box={left:number;right:number;top:number;bottom:number};
  const taken:Box[]=points.map(({x,y,radius:r})=>({left:x-r-5,right:x+r+5,top:y-r-5,bottom:y+r+5}));
  const rank=({node,radius}:typeof points[number])=>node.id===spot?1000:radius;
  const ordered=points.slice().sort((a,b)=>rank(b)-rank(a)).map(({node,x,y,radius})=>{
    const full=node.kind==="paragraph" && !node.masked?node.label
      .replace(/^(第\s*\d+\s*段\s*·\s*)20\d{2}年(?:[一二三四]季度|\d{1,2}月)，/,"$1")
      .replace(/^(第)\s*(\d+)\s*(段)/,"$1$2$3"):node.shortLabel || node.label;
    const label=full.length>13?full.slice(0,12)+"…":full;
    const w=Math.max(36,Math.min(168,Array.from(label).reduce((sum,c)=>sum+(/[a-z0-9. ·]/i.test(c)?7:12),10),sim.width-16));
    const offsets=[[0,radius+7],[0,-radius-27],[w/2+radius+6,-9],[-w/2-radius-6,-9],
      [w*.35,radius+7],[-w*.35,radius+7],[w*.35,-radius-27],[-w*.35,-radius-27]];
    let left=-w/2,offset:number|undefined;
    for(const [dx,dy] of offsets) {
      const l=Math.max(5,Math.min(sim.width-w-5,x+dx-w/2));
      const area={left:l,right:l+w,top:y+dy,bottom:y+dy+19};
      if(area.top<1 || area.bottom>sim.height-1 || taken.some(b=>
        area.left<b.right+2 && area.right>b.left-2 && area.bottom>b.top && area.top<b.bottom)) continue;
      taken.push(area);
      offset=dy;left=l-x;
      break;
    }
    return {node,x,y,label,w,left,offset:offset ?? (node.id===spot?radius+7:undefined)};
  });
  // Preserve keyboard order while the hover label gets collision priority.
  const order=new Map(nodes.map((n,i)=>[n.id,i]));
  return ordered.sort((a,b)=>order.get(a.node.id)!-order.get(b.node.id)!);
}
