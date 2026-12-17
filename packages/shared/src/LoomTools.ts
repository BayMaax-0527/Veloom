export const loomTools = [
  { name: "veloom_loom_search", description: "按用户请求查找本项目获准的历史事实与原件。query 为查询内容。" },
  { name: "veloom_loom_work", description: "查看本项目获准的最新工作进展与未完成工作，可用 query 筛选。" },
  {
    name: "veloom_loom_watch",
    description: "仅在用户明确要求持续关注时登记本项目关注，query 为关注条件。需本人确认，不能发送或写文件。",
  },
] as const;
export type LoomToolName = (typeof loomTools)[number]["name"];
export type LoomToolCall = (name: string, query: string) => Promise<string>;
