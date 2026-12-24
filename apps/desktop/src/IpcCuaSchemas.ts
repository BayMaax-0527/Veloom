import { z } from "zod";

const emptyTuple = z.tuple([]);

export const CUA_IPC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  "veloom:cua:getStatus": emptyTuple,
  "veloom:cua:installRuntime": emptyTuple,
  "veloom:cua:openPermissionSettings": z.tuple([z.enum(["accessibility", "screen", "calendars"])]),
  "veloom:cua:revealHelper": emptyTuple,
  "veloom:cua:setRoutePolicy": z.tuple([z.enum(["auto", "direct_only", "force_inject"])]),
  "veloom:cua:setAppRule": z.tuple([
    z.string().trim().min(1).max(256),
    z.enum(["always_allow", "always_deny"]),
  ]),
  "veloom:cua:removeAppRule": z.tuple([z.string().trim().min(1).max(256)]),
  "veloom:cua:emergencyStop": emptyTuple,
  "veloom:cua:getMonitorSnapshot": emptyTuple,
  "veloom:cua:bringWindowToFront": z.tuple([
    z.strictObject({
      appId: z.string().max(1024).optional(),
      appName: z.string().trim().min(1).max(256),
      windowId: z.string().max(128).optional(),
    }),
  ]),
  "veloom:cua:revokeSessionGrant": z.tuple([z.string().trim().min(1).max(256)]),
  "veloom:cua:setOverlayVisible": z.tuple([z.boolean()]),
  "veloom:cua:dismissMonitor": emptyTuple,
};
