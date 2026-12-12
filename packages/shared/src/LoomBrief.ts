import type { CoreProposal, LoomDomain } from "./LoomCoreTypes.js";

export interface BriefReference {
  id:string;
  matter:string;
  revision:number;
}
export interface BriefItem extends BriefReference {
  title:string;
  priority:CoreProposal["priority"];
  domain:LoomDomain;
  proposal:string;
  detail:string;
  due:string;
  risk:boolean;
  unread:boolean;
}
export interface BriefChange extends BriefReference {
  /** Local historical check only. It cannot be assigned by a numbered instruction. */
  deadlineReview?:true;
  title:string;
  domain:LoomDomain;
  detail:string;
  risk:boolean;
  unread:boolean;
}
export interface BriefIssue {
  id:string;
  title:string;
  start:string;
  end:string;
  detail:string;
  kind:"capacity"|"time";
  priority:CoreProposal["priority"];
  unread:boolean;
}
export interface BriefSnapshot {
  id:string;
  scope:number;
  items:BriefReference[];
}
export interface CoreBrief extends BriefSnapshot {
  readId:string;
  items:BriefItem[];
  later:(BriefItem & {until?:string})[];
  changes:BriefChange[];
  conflicts:BriefIssue[];
  notify:boolean;
}
export type BriefCommand =
  | {op:"seen"; id:string; section?:"visible" | "changes"}
  | {op:"restore"; item:BriefReference}
  | {op:"arrange"; snapshot:BriefSnapshot; instruction:string};
export type BriefReply = {
  held:number[];
  skipped:number[];
  references:(BriefReference & {position:number})[];
  note?:string;
};
export function briefSnapshot(brief:CoreBrief):BriefSnapshot {
  return {id:brief.id,scope:brief.scope,items:brief.items.map(({id,matter,revision})=>({id,matter,revision}))};
}
